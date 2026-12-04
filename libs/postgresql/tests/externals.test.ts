// ADR 0024 Decisions 2 and 3: externals in the model and its diagnostics, canonical statements,
// calls to external functions, the canonical form and lowering. Native checks of the
// `valid-external` fixtures are in native.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import { diffDatabases, SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import {
  canonicalDatabaseSchema,
  encodeMigration,
  fromDatabaseSchema,
  lowerMigration,
  resolveSemanticSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf, script, upMigration } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(
    Effect.result(Effect.flatMap(schemaDocument.decode(sql), (items) => toDatabaseSchema(items))),
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics;
};

const codesOf = (sql: string) =>
  diagnosticsOf(sql).map((item) => [item.code, item.table.schema, item.table.name]);

const written = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (statements) =>
      schemaDocument.encode(statements),
    ),
  );

const format = (sql: string): string =>
  Effect.runSync(
    Effect.flatMap(schemaDocument.decode(sql), (items) => schemaDocument.encode(items)),
  );

const migration = (beforeSql: string, afterSql: string): string => {
  const before = modelOf(beforeSql);
  const after = modelOf(afterSql);
  return Effect.runSync(script(upMigration(before, after), before, after));
};

const externals = `DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY, email character varying(255) UNIQUE);
DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;`;

const fixture = readFileSync(
  new URL("./fixtures/schema/valid-external/external-objects.sql", import.meta.url),
  "utf8",
);

test("declarations map to externals, keys as table constraints with the primary key first", () => {
  const model = modelOf(`DECLARE EXTERNAL TABLE Auth.users (
      email varchar(255) UNIQUE, id uuid NOT NULL, tags text[], PRIMARY KEY (id), UNIQUE (id, email));
    DECLARE EXTERNAL FUNCTION auth.f(a int, text[]) RETURNS SETOF text VOLATILE;
    DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE`);
  assert.deepEqual(model.tables, []);
  assert.deepEqual(model.externals, {
    functions: [
      {
        definition: { returns: { setOf: true, type: { name: "text" } } },
        identity: { name: "f", schema: "auth" },
        name: "f",
        signature: [{ name: "integer" }, { dimensions: 1, name: "text" }],
      },
      {
        definition: { returns: { type: { name: "uuid" } }, volatility: "stable" },
        identity: { name: "uid", schema: "auth" },
        name: "uid",
        signature: [],
      },
    ],
    tables: [
      {
        columns: [
          {
            constraints: [],
            dataType: { modifiers: [255], name: "character varying" },
            key: "email",
            name: "email",
          },
          {
            constraints: [{ kind: "NotNull", properties: {} }],
            dataType: { name: "uuid" },
            key: "id",
            name: "id",
          },
          { constraints: [], dataType: { dimensions: 1, name: "text" }, key: "tags", name: "tags" },
        ],
        constraints: [
          { kind: "PrimaryKey", properties: { columns: ["id"] } },
          { kind: "Unique", properties: { columns: ["email"] } },
          { kind: "Unique", properties: { columns: ["id", "email"] } },
        ],
        identity: { name: "users", schema: "auth" },
        name: "users",
        options: {},
      },
    ],
  });
  assert.equal(modelOf("CREATE TABLE t (a integer)").externals, undefined);
});

test("declaration diagnostics name the object", () => {
  assert.deepEqual(
    codesOf(`DECLARE EXTERNAL TABLE auth.users ();
      DECLARE EXTERNAL TABLE auth.users ();
      DECLARE EXTERNAL FUNCTION auth.f(int) RETURNS void;
      DECLARE EXTERNAL FUNCTION auth.f(integer) RETURNS text`),
    [
      ["DuplicateExternal", "auth", "users"],
      ["DuplicateExternal", "auth", "f"],
    ],
  );
  assert.deepEqual(
    codesOf(`DECLARE EXTERNAL TABLE users ();
      CREATE SCHEMA app; DECLARE EXTERNAL FUNCTION app.f() RETURNS void`),
    [
      ["ExternalInManagedNamespace", "public", "users"],
      ["ExternalInManagedNamespace", "app", "f"],
    ],
  );
  const long = "x".repeat(64);
  assert.deepEqual(codesOf(`DECLARE EXTERNAL TABLE auth.users (${long} integer)`), [
    ["NameTooLong", "auth", "users"],
  ]);
  assert.deepEqual(codesOf("DECLARE EXTERNAL TABLE auth.users (a integer, a text)"), [
    ["DuplicateColumn", "auth", "users"],
  ]);
});

test("an undeclared foreign key target or column is located on the reference", () => {
  assert.deepEqual(diagnosticsOf("CREATE TABLE p (id uuid REFERENCES auth.users (id))"), [
    {
      code: "UndeclaredTable",
      column: "id",
      message:
        "Table public.p references auth.users, which no CREATE TABLE or DECLARE EXTERNAL TABLE declares",
      missing: { table: { name: "users", schema: "auth" } },
      side: "after",
      statement: 0,
      table: { name: "p", schema: "public" },
    },
  ]);
  const found = diagnosticsOf(`DECLARE EXTERNAL TABLE auth.users (id uuid PRIMARY KEY);
    CREATE TABLE t (a uuid, b uuid REFERENCES auth.users (uid));
    ALTER TABLE t ADD FOREIGN KEY (a) REFERENCES users (id);
    ALTER TABLE t ADD FOREIGN KEY (a, b) REFERENCES t (a, c);
    CREATE VIEW v AS SELECT 1;
    CREATE TABLE u (a integer REFERENCES v)`);
  assert.deepEqual(
    found.map((item) => [item.code, item.table.name, item.column]),
    [
      // ALTER TABLE resolves at its statement, a declaration against the whole document.
      ["UndeclaredTable", "t", undefined],
      ["UndeclaredColumn", "t", undefined],
      ["UndeclaredColumn", "t", "b"],
      ["UndeclaredTable", "u", "a"],
    ],
  );
});

test("each undeclared relation of a view FROM is reported, CTE names excluded", () => {
  const found = diagnosticsOf(`CREATE TABLE t (a integer); CREATE INDEX i ON t (a);
    CREATE MATERIALIZED VIEW m AS
      WITH c AS (SELECT a FROM t), d AS (SELECT a FROM c JOIN d ON true)
      SELECT a FROM d WHERE a IN (SELECT a FROM auth.users) UNION SELECT a FROM i`);
  assert.deepEqual(
    found.map((item) => [item.code, item.table.name, item.message.split(", which")[0]]),
    [
      ["UndeclaredTable", "m", "View public.m reads public.d"],
      ["UndeclaredTable", "m", "View public.m reads auth.users"],
      ["UndeclaredTable", "m", "View public.m reads public.i"],
    ],
  );
});

test("references resolve to tables, views, sequences and externals in any order", () => {
  modelOf(`CREATE VIEW v AS SELECT 1
      FROM w CROSS JOIN m CROSS JOIN s CROSS JOIN t_id_seq CROSS JOIN t CROSS JOIN auth.users;
    CREATE VIEW w AS SELECT 1;
    CREATE MATERIALIZED VIEW m AS SELECT 1;
    CREATE SEQUENCE s;
    CREATE TABLE c (a integer REFERENCES t, b uuid REFERENCES auth.users (id));
    CREATE TABLE t (id serial PRIMARY KEY);
    DECLARE EXTERNAL TABLE auth.users (id uuid PRIMARY KEY)`);
});

test("UndeclaredNamespace carries the DECLARE EXTERNAL hint", () => {
  for (const sql of [
    "CREATE TABLE auth.t ()",
    "CREATE VIEW auth.v AS SELECT 1",
    "CREATE SEQUENCE auth.s",
    "CREATE FUNCTION auth.f() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
  ]) {
    const [first] = diagnosticsOf(sql);
    assert.equal(first!.code, "UndeclaredNamespace");
    assert.match(first!.message, /; declare objects that another tool owns with DECLARE EXTERNAL$/);
  }
});

test("fromDatabaseSchema writes externals after CREATE SCHEMA, ordered by key", () => {
  const text = written(
    modelOf(`DECLARE EXTERNAL FUNCTION auth.z(a int, text[]) RETURNS SETOF text VOLATILE;
      DECLARE EXTERNAL FUNCTION auth.a() RETURNS void IMMUTABLE;
      CREATE TABLE t (a integer);
      DECLARE EXTERNAL TABLE b.t ();
      DECLARE EXTERNAL TABLE auth.users (email text UNIQUE, id uuid NOT NULL PRIMARY KEY);
      CREATE SCHEMA app; CREATE SEQUENCE app.s`),
  );
  const order = [
    "CREATE SCHEMA app",
    "DECLARE EXTERNAL TABLE auth.users",
    "DECLARE EXTERNAL TABLE b.t",
    "DECLARE EXTERNAL FUNCTION auth.a() RETURNS VOID IMMUTABLE",
    "DECLARE EXTERNAL FUNCTION auth.z(INTEGER, TEXT[]) RETURNS SETOF TEXT;",
    "CREATE SEQUENCE",
    "CREATE TABLE",
  ].map((item) => text.indexOf(item));
  assert.ok(
    order.every((at) => at >= 0),
    text,
  );
  assert.deepEqual(
    order,
    order.toSorted((left, right) => left - right),
    text,
  );
  assert.match(text, /email TEXT,\s+id UUID NOT NULL,\s+PRIMARY KEY \(id\),\s+UNIQUE \(email\)/);
  assert.equal(format(text), text);
  assert.equal(written(modelOf(text)), text);
});

test("fromDatabaseSchema refuses external content a declaration cannot carry", () => {
  const model = modelOf(externals);
  const [table] = model.externals!.tables!;
  const [fn] = model.externals!.functions!;
  for (const [changed, message] of [
    [{ tables: [{ ...table!, options: { x: true } }] }, /auth\.users has options/],
    [
      { tables: [{ ...table!, constraints: [{ kind: "Check", properties: {} }] }] },
      /unnamed PRIMARY KEY and UNIQUE/,
    ],
    [
      { functions: [{ ...fn!, definition: { ...fn!.definition, language: "sql" } }] },
      /auth\.uid can only define its result and volatility/,
    ],
    [{ tables: "x" }, /malformed externals/],
  ] as const) {
    const result = Effect.runSync(
      Effect.result(
        fromDatabaseSchema({
          ...model,
          externals: changed as DatabaseSchema["externals"] & object,
        }),
      ),
    );
    assert.ok(Result.isFailure(result) && result.failure instanceof EncodeError);
    assert.match(result.failure.message, message);
  }
});

test("calls resolve to external functions declared earlier, volatile unless declared", () => {
  const model = modelOf(`${externals} CREATE TABLE t (a uuid NOT NULL DEFAULT auth.uid())`);
  const [column] = model.tables[0]!.columns;
  assert.equal(
    (column!.constraints[1]!.properties["expression"] as { schema: string }).schema,
    "auth",
  );
  // As with declared functions, the default is not known to give a value.
  const resolved = Effect.runSync(resolveSemanticSchema(model)).schema.relations[0]!;
  assert.ok(resolved.status === "resolved");
  assert.notDeepEqual(resolved.columns[0]!.insert.omission, { status: "known", value: "allowed" });
  const codes = (sql: string) => diagnosticsOf(sql).map((item) => item.code);
  assert.deepEqual(
    codes(
      "CREATE TABLE t (a uuid DEFAULT auth.uid()); DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid",
    ),
    ["UndeclaredFunction"],
  );
  assert.deepEqual(codes(`${externals} CREATE TABLE t (a uuid DEFAULT uid())`), [
    "UndeclaredFunction",
  ]);
  assert.deepEqual(
    codes(
      "DECLARE EXTERNAL FUNCTION auth.f(int) RETURNS int; CREATE TABLE t (a int); CREATE INDEX i ON t ((auth.f(a)))",
    ),
    ["FunctionNotImmutable"],
  );
  modelOf(
    "DECLARE EXTERNAL FUNCTION auth.f(int) RETURNS int IMMUTABLE; CREATE TABLE t (a int); CREATE INDEX i ON t ((auth.f(a)))",
  );
});

test("canonicalDatabaseSchema resolves implicit columns against externals and drops them", () => {
  const canonical = Effect.runSync(canonicalDatabaseSchema(modelOf(fixture)));
  assert.equal(canonical.externals, undefined);
  assert.equal(canonical.functions, undefined);
  const notes = canonical.tables.find((table) => table.name === "notes")!;
  assert.deepEqual(
    notes.constraints.find((item) => item.kind === "ForeignKey")!.properties["referencedColumns"],
    ["id"],
  );
  const result = Effect.runSync(
    Effect.result(
      canonicalDatabaseSchema(
        modelOf(
          "DECLARE EXTERNAL TABLE auth.users (id uuid); CREATE TABLE t (a uuid REFERENCES auth.users)",
        ),
      ),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.match(result.failure.message, /auth\.users, which has no primary key/);
});

test("lowering references externals schema-qualified and never creates, alters or drops them", () => {
  const up = migration("", fixture);
  assert.doesNotMatch(up, /(CREATE|ALTER|DROP) (SCHEMA|TABLE|FUNCTION)[^(;]* auth\b/);
  assert.doesNotMatch(up, /DECLARE/);
  for (const reference of ["REFERENCES auth.users", "FROM auth.users", "DEFAULT auth.uid()"]) {
    assert.ok(up.includes(reference), `${reference} in\n${up}`);
  }
  // A foreign key or view on an external adds no dependency: the usual phase order holds.
  assert.ok(up.indexOf("CREATE TABLE app.notes") < up.indexOf("REFERENCES auth.users"));
  const down = migration(fixture, "");
  assert.ok(down.includes("DROP VIEW public.members"), down);
  assert.doesNotMatch(down, /auth\./);
});

test("a change beside externals leaves the views and foreign keys that use them", () => {
  const up = migration(fixture, `${fixture}\nCREATE TABLE extra (a integer);`);
  assert.doesNotMatch(up, /auth\./);
});

test("edits that only change externals generate no migration", () => {
  const before = modelOf(fixture);
  const after = modelOf(
    fixture
      .replace("email text UNIQUE)", "email text UNIQUE, name text)")
      .replace("RETURNS uuid STABLE;", "RETURNS uuid;\nDECLARE EXTERNAL TABLE auth.roles ();"),
  );
  assert.notDeepEqual(after.externals, before.externals);
  assert.deepEqual(Effect.runSync(diffDatabases(before, after)).changes, []);
  const plan = Effect.runSync(
    Effect.flatMap(lowerMigration(upMigration(before, after), before, after), (result) =>
      Effect.map(encodeMigration(result), (text) => ({ result, text })),
    ),
  );
  assert.deepEqual(plan.result.operations, []);
});
