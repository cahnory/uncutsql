// ADR 0026 Decision 3, functions: calls to the catalog functions of declared extensions, their
// diagnostics and the insert omission of their defaults (Decision 4). Native checks of the
// `valid-external/extension-functions*.sql` fixtures are in native.test.ts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import {
  fromDatabaseSchema,
  resolveSemanticSchema,
  schema,
  toDatabaseSchema,
} from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const diagnosticsOf = (sql: string): readonly DiffDiagnostic[] => {
  const result = Effect.runSync(
    Effect.result(toDatabaseSchema(Effect.runSync(schemaDocument.decode(sql)))),
  );
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics;
};

/** The only diagnostic of a document, as `code: message`. */
const problem = (sql: string): string => {
  const found = diagnosticsOf(sql);
  assert.equal(found.length, 1, JSON.stringify(found));
  return `${found[0]!.code}: ${found[0]!.message}`;
};

const written = (model: DatabaseSchema): string =>
  Effect.runSync(
    Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), (statements) =>
      schemaDocument.encode(statements),
    ),
  );

/** The default expression of a column of the first table. */
const defaultOf = (model: DatabaseSchema, column: string): unknown =>
  model.tables[0]!.columns!.find((item) => item.name === column)!.constraints!.find(
    (item) => item.kind === "Default",
  )!.properties["expression"];

const call = (name: string, schemaName?: string) => ({
  _tag: "FunctionCall",
  arguments: [],
  name,
  ...(schemaName === undefined ? {} : { schema: schemaName }),
});

const uuid = 'CREATE EXTENSION "uuid-ossp";';
const externalUuid = 'DECLARE EXTERNAL EXTENSION "uuid-ossp" SCHEMA extensions;';
const movedUuid = 'CREATE SCHEMA extensions; CREATE EXTENSION "uuid-ossp" SCHEMA extensions;';

test("calls resolve to extensions in public, unqualified or qualified", () => {
  const bare = modelOf(`${uuid} CREATE TABLE t (a uuid DEFAULT uuid_generate_v4())`);
  const qualified = modelOf(`${uuid} CREATE TABLE t (a uuid DEFAULT public.uuid_generate_v4())`);
  assert.deepEqual(bare, qualified);
  assert.deepEqual(defaultOf(bare, "a"), { ...call("uuid_generate_v4"), schema: "public" });
});

test("calls to managed and external extensions in another schema resolve when qualified", () => {
  for (const declaration of [movedUuid, externalUuid]) {
    const model = modelOf(
      `${declaration} CREATE TABLE t (a uuid DEFAULT extensions.uuid_generate_v4())`,
    );
    assert.deepEqual(defaultOf(model, "a"), call("uuid_generate_v4", "extensions"));
  }
});

test("the qualifier must match the extension's schema", () => {
  assert.match(
    problem(`${externalUuid} CREATE TABLE t (a uuid DEFAULT uuid_generate_v4())`),
    /^UndeclaredFunction: .*extension uuid-ossp, which is in schema extensions; write extensions\.uuid_generate_v4\(…\)/,
  );
  assert.match(
    problem(`${uuid} CREATE TABLE t (a uuid DEFAULT other.uuid_generate_v4())`),
    /^UndeclaredFunction: .*which is in schema public; write public\.uuid_generate_v4\(…\)/,
  );
});

test("arity follows the catalog, with defaults", () => {
  modelOf(`CREATE EXTENSION fuzzystrmatch; CREATE TABLE t (a text DEFAULT metaphone('a', 4))`);
  modelOf(`CREATE EXTENSION pg_stat_statements;
    CREATE VIEW v AS SELECT pg_stat_statements_reset(), pg_stat_statements_reset(1, 2)`);
  const message = problem(`${uuid} CREATE TABLE t (a uuid DEFAULT uuid_generate_v4(1))`);
  assert.match(message, /declared overloads: public\.uuid_generate_v4\(\)/);
  assert.doesNotMatch(message, /provided by extension/);
});

test("an undeclared extension function names its extension", () => {
  assert.match(
    problem("CREATE TABLE t (a uuid DEFAULT uuid_generate_v4())"),
    /^UndeclaredFunction: .*; uuid_generate_v4 is provided by extension uuid-ossp; declare it with CREATE EXTENSION "uuid-ossp"$/,
  );
  assert.match(
    problem("CREATE TABLE t (a uuid DEFAULT extensions.uuid_generate_v4())"),
    /declare it with CREATE EXTENSION "uuid-ossp" SCHEMA extensions$/,
  );
  assert.match(
    problem(`CREATE TABLE t (a uuid DEFAULT uuid_generate_v4()); ${uuid}`),
    /uuid_generate_v4 is provided by extension uuid-ossp, which is declared later/,
  );
});

test("extension overloads of built-in names do not make a call ambiguous", () => {
  const model = modelOf(`CREATE EXTENSION pgcrypto; CREATE EXTENSION citext;
    CREATE TABLE t (
      a uuid DEFAULT gen_random_uuid(),
      b text CHECK (replace(b, 'a', 'b') <> '' AND regexp_match(b, 'a') IS NOT NULL),
      c uuid DEFAULT public.gen_random_uuid(),
      d uuid DEFAULT pg_catalog.gen_random_uuid()
    )`);
  assert.deepEqual(defaultOf(model, "a"), call("gen_random_uuid"));
  assert.deepEqual(defaultOf(model, "c"), call("gen_random_uuid", "public"));
  assert.deepEqual(defaultOf(model, "d"), call("gen_random_uuid", "pg_catalog"));
  assert.equal(written(modelOf(written(model))), written(model));
});

test("catalog volatility and result drive the position checks", () => {
  assert.match(
    problem(`${uuid} CREATE TABLE t (a text); CREATE INDEX i ON t ((uuid_generate_v4()))`),
    /^FunctionNotImmutable: .*public\.uuid_generate_v4\(\), which is not IMMUTABLE/,
  );
  modelOf(
    `${uuid} CREATE TABLE t (a text); CREATE INDEX i ON t ((uuid_generate_v5(uuid_nil(), a)))`,
  );
  assert.match(
    problem(`CREATE EXTENSION hstore; CREATE TABLE t (a hstore CHECK (skeys(a) <> ''))`),
    /^SetReturningFunctionCall: /,
  );
  assert.match(
    problem(`${uuid} CREATE TABLE t (a integer, b uuid GENERATED ALWAYS AS (uuid_nil()) VIRTUAL)`),
    /^UserFunctionInVirtualColumn: /,
  );
});

const insertOmission = (sql: string): readonly unknown[] => {
  const resolution = Effect.runSync(resolveSemanticSchema(modelOf(sql)));
  const relation = resolution.schema.relations[0]!;
  assert.ok(relation.status === "resolved");
  return relation.columns.map((column) => column.insert.omission);
};

const allowed = { status: "known", value: "allowed" };

test("an extension uuid default makes a NOT NULL column optional on insert", () => {
  for (const [declaration, qualifier] of [
    [uuid, ""],
    [uuid, "public."],
    [externalUuid, "extensions."],
    ["CREATE SCHEMA tools; CREATE EXTENSION pgcrypto SCHEMA tools;", "tools."],
  ] as const) {
    const name = qualifier === "tools." ? "gen_random_uuid" : "uuid_generate_v4";
    assert.deepEqual(
      insertOmission(
        `${declaration} CREATE TABLE t (a uuid NOT NULL DEFAULT ${qualifier}${name}())`,
      ),
      [allowed],
      `${declaration} ${qualifier}`,
    );
  }
});

test("an extension call outside the closed list stays conditional", () => {
  const [omission] = insertOmission(
    "CREATE EXTENSION pg_trgm; CREATE TABLE t (a real NOT NULL DEFAULT show_limit())",
  );
  assert.equal((omission as { status: string }).status, "conditional");
});

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/schema/valid-external/${name}`, import.meta.url), "utf8");

test("the fixtures model, and read back from their written form", () => {
  for (const name of ["extension-functions.sql", "extension-functions-external.sql"]) {
    const model = modelOf(fixture(name));
    // Extensions are written by name, so the written forms are compared.
    assert.equal(written(modelOf(written(model))), written(model), name);
  }
  const model = modelOf(fixture("extension-functions.sql"));
  assert.deepEqual(defaultOf(model, "guid"), call("uuid_generate_v4", "public"));
  assert.deepEqual(defaultOf(model, "public_id"), call("uuid_generate_v4", "public"));
});
