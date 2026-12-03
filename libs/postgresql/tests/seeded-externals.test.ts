// ADR 0036 amendment A2: externals that seed `toDatabaseSchema`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import { SchemaDiffError } from "@uncutsql/core";
import type { DatabaseExternals, DatabaseSchema } from "@uncutsql/core";

import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);

const declarations = `DECLARE EXTERNAL TYPE auth.role AS ENUM ('admin', 'member');
DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY, email text);
DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;
DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;`;

const seed: DatabaseExternals = modelOf(declarations).externals!;

const read = (sql: string, externals: DatabaseExternals = seed) =>
  Effect.runSync(
    Effect.result(
      Effect.flatMap(schemaDocument.decode(sql), (items) =>
        toDatabaseSchema(items, "after", { externals }),
      ),
    ),
  );

const replay = (sql: string, externals?: DatabaseExternals): DatabaseSchema => {
  const result = read(sql, externals);
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? String(result.failure) : sql);
  return result.success;
};

const failuresOf = (sql: string) => {
  const result = read(sql);
  assert.ok(Result.isFailure(result) && result.failure instanceof SchemaDiffError, sql);
  return result.failure.diagnostics.map((item) => [item.code, item.statement]);
};

const posts = `CREATE TABLE posts (
  id integer NOT NULL,
  author uuid DEFAULT auth.uid() REFERENCES auth.users (id),
  role auth.role DEFAULT 'admin',
  slug extensions.citext
);`;

test("the dialect says it supports externals", () => {
  assert.equal(dialect.supportsExternals, true);
});

test("seeded externals are declared before the first statement", () => {
  const sql = `${posts}
ALTER TABLE posts ADD COLUMN editor uuid;
ALTER TABLE posts ADD CONSTRAINT posts_editor FOREIGN KEY (editor) REFERENCES auth.users (id);
INSERT INTO auth.users (id) SELECT auth.uid();`;
  const expected = modelOf(`${declarations}
${posts}
ALTER TABLE posts ADD COLUMN editor uuid;
ALTER TABLE posts ADD CONSTRAINT posts_editor FOREIGN KEY (editor) REFERENCES auth.users (id);`);
  assert.deepEqual(replay(sql), expected);
  assert.ok(Result.isFailure(read(sql, {})));
});

test("a seed alone, or declared again by the document, causes no diagnostic", () => {
  assert.deepEqual(replay("").externals, seed);
  assert.deepEqual(replay(declarations).externals, seed);
  assert.deepEqual(replay(`${declarations}\n${posts}`), modelOf(`${declarations}\n${posts}`));
});

test("a reference the seed does not declare fails at its statement", () => {
  const first = "CREATE TABLE a (id uuid, mail text);\n";
  const key = "ALTER TABLE a ADD CONSTRAINT f FOREIGN KEY";
  assert.deepEqual(failuresOf(`${first}${key} (id) REFERENCES auth.users (nope);`), [
    ["UndeclaredColumn", 1],
  ]);
  assert.deepEqual(failuresOf(`${first}INSERT INTO auth.users (nope) SELECT 1;`), [
    ["UndeclaredColumn", 1],
  ]);
  assert.deepEqual(failuresOf(`${first}${key} (mail) REFERENCES auth.users (email);`), [
    ["MissingReferencedKey", 1],
  ]);
  assert.deepEqual(failuresOf(`${first}CREATE TABLE b (role auth.missing);`), [
    ["UndeclaredType", 1],
  ]);
  assert.deepEqual(failuresOf(`${first}CREATE TABLE b (id uuid DEFAULT auth.missing());`), [
    ["UndeclaredFunction", 1],
  ]);
});

test("a seeded external is hidden while the structure manages its namespace", () => {
  const managed = replay(`CREATE SCHEMA auth;
CREATE TYPE auth.role AS ENUM ('owner');
CREATE TABLE auth.users (id integer);
CREATE FUNCTION auth.uid() RETURNS integer LANGUAGE sql AS 'SELECT 1';`);
  assert.deepEqual(managed.externals, { extensions: seed.extensions });
  assert.deepEqual(failuresOf("CREATE SCHEMA auth;\nCREATE TABLE a (r auth.role);"), [
    ["UndeclaredType", 1],
  ]);
  // Seen again once the schema is dropped.
  assert.deepEqual(replay("CREATE SCHEMA auth;\nDROP SCHEMA auth;").externals, seed);
});

test("a seeded extension is hidden while a managed extension has its name", () => {
  const create = "CREATE SCHEMA app;\nCREATE EXTENSION citext SCHEMA app;";
  assert.equal(replay(create).externals?.extensions, undefined);
  assert.deepEqual(replay(`${create}\nDROP EXTENSION citext;`).externals, seed);
  assert.deepEqual(failuresOf(`${create}\nCREATE TABLE a (slug extensions.citext);`), [
    ["UndeclaredType", 2],
  ]);
});

test("a change of a managed type leaves the seeded externals as declared", () => {
  const external = modelOf(`CREATE TYPE state AS ENUM ('on');
DECLARE EXTERNAL TABLE auth.flags (state public.state);`).externals!;
  const model = replay(
    `CREATE TYPE status AS ENUM ('on');
ALTER TYPE status RENAME TO state;
CREATE TABLE a (s state);`,
    external,
  );
  assert.deepEqual(model.externals, external);
});
