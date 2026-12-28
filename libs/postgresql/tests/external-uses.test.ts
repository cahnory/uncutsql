// ADR 0038 Decision 1: what `toDatabaseSchema` reports that references resolved against.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect, Result } from "effect";

import { document } from "@uncutsql/codec";
import type { DatabaseExternals, ExternalUse } from "@uncutsql/core";

import { dialect, schema, toDatabaseSchema } from "../src/index.ts";
import { trivia } from "../src/tokens.ts";
import { modelOf } from "./workflow.ts";

const schemaDocument = document(schema, trivia);
const parse = (sql: string) => Effect.runSync(schemaDocument.decode(sql));

const declarations = `DECLARE EXTERNAL TYPE auth.role AS ENUM ('admin', 'member');
DECLARE EXTERNAL TABLE auth.users (id uuid NOT NULL PRIMARY KEY, email text UNIQUE, name text);
DECLARE EXTERNAL FUNCTION auth.uid() RETURNS uuid STABLE;
DECLARE EXTERNAL EXTENSION citext SCHEMA extensions;`;

const seed: DatabaseExternals = modelOf(declarations).externals!;
const users = seed.tables![0]!;

/** The part of `auth.users` with the named columns and the key of kind `key`. */
const part = (columns: readonly string[], key?: "PrimaryKey" | "Unique"): DatabaseExternals => ({
  tables: [
    {
      ...users,
      columns: users.columns.filter((column) => columns.includes(column.name)),
      constraints: users.constraints.filter((item) => item.kind === key),
    },
  ],
});
const uid: DatabaseExternals = { functions: seed.functions! };
const role: DatabaseExternals = { enums: seed.enums! };
const citext: DatabaseExternals = { extensions: seed.extensions! };

const usesOf = (sql: string, externals: DatabaseExternals | undefined = seed) => {
  const uses: ExternalUse[] = [];
  Effect.runSync(
    toDatabaseSchema(parse(sql), "after", {
      ...(externals === undefined ? {} : { externals }),
      onExternalUse: (use) => uses.push(use),
    }),
  );
  return uses;
};

const reported = (sql: string) => usesOf(sql).map((use) => [use.statement, use.externals]);

test("a foreign key reports the table, the referenced columns and their key", () => {
  assert.deepEqual(
    reported(`CREATE TABLE a (u uuid REFERENCES auth.users (id), mail text);
ALTER TABLE a ADD FOREIGN KEY (mail) REFERENCES auth.users (email);
ALTER TABLE a ADD COLUMN owner uuid REFERENCES auth.users;
CREATE TABLE b (u uuid, FOREIGN KEY (u) REFERENCES auth.users);`),
    [
      [0, part(["id"], "PrimaryKey")],
      [1, part(["email"], "Unique")],
      [2, part(["id"], "PrimaryKey")],
      [3, part(["id"], "PrimaryKey")],
    ],
  );
});

test("a view and a data statement report the table", () => {
  assert.deepEqual(
    reported(`CREATE VIEW v AS SELECT email FROM auth.users;
INSERT INTO auth.users (id, name) SELECT auth.users.id, auth.users.name FROM auth.users;
BEGIN;
LOCK TABLE auth.users IN ACCESS EXCLUSIVE MODE;`),
    [
      [0, part([])],
      [1, part(["id", "name"])],
      [1, part([])],
      [3, part([])],
    ],
  );
});

test("a function call reports the function wherever it stands", () => {
  assert.deepEqual(
    reported(`CREATE TABLE a (u uuid DEFAULT auth.uid(), CHECK (u <> auth.uid()));
ALTER TABLE a ALTER COLUMN u SET DEFAULT auth.uid();
CREATE VIEW v AS SELECT auth.uid() AS u;
CREATE INDEX a_u ON a (u) WHERE u IS NOT NULL;`),
    [
      [0, uid],
      [1, uid],
      [2, uid],
    ],
  );
  const immutable = modelOf(`DECLARE EXTERNAL FUNCTION auth.one() RETURNS integer IMMUTABLE;
DECLARE EXTERNAL FUNCTION auth.log() RETURNS trigger;`).externals!;
  const [log, one] = ["log", "one"].map((name) =>
    immutable.functions!.find((fn) => fn.name === name),
  );
  assert.deepEqual(
    usesOf(
      `CREATE TABLE a (n integer, g integer GENERATED ALWAYS AS (auth.one()) STORED);
CREATE INDEX a_n ON a ((n + auth.one()));
CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW EXECUTE FUNCTION auth.log();`,
      immutable,
    ).map((use) => [use.statement, use.externals]),
    [
      [0, { functions: [one!] }],
      [1, { functions: [one!] }],
      [2, { functions: [log!] }],
    ],
  );
});

test("a column, argument, result or cast of an external enum type reports the enum", () => {
  assert.deepEqual(
    reported(`CREATE TABLE a (r auth.role);
CREATE FUNCTION f(r auth.role) RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION g() RETURNS auth.role LANGUAGE sql AS 'SELECT NULL';
CREATE VIEW v AS SELECT 'admin'::auth.role AS r;`),
    [
      [0, role],
      [1, role],
      [2, role],
      [3, role],
    ],
  );
});

test("an object of an external extension reports the extension", () => {
  assert.deepEqual(reported("CREATE TABLE a (slug extensions.citext);"), [[0, citext]]);
  const trgm = modelOf("DECLARE EXTERNAL EXTENSION pg_trgm SCHEMA extensions;").externals!;
  assert.deepEqual(
    usesOf(
      `CREATE TABLE a (t text);
CREATE INDEX a_t ON a USING gin (t extensions.gin_trgm_ops);
CREATE VIEW v AS SELECT extensions.similarity(t, 'x') AS s FROM a;`,
      trgm,
    ).map((use) => [use.statement, use.externals]),
    [
      [1, trgm],
      [2, trgm],
    ],
  );
});

test("a managed object, or a declaration alone, reports nothing", () => {
  assert.deepEqual(usesOf(declarations), []);
  assert.deepEqual(
    usesOf(`CREATE TABLE a (id uuid PRIMARY KEY);
CREATE TABLE b (a uuid REFERENCES a);
CREATE VIEW v AS SELECT id FROM a;`),
    [],
  );
});

test("a document's own declaration reports its shape, also when it comes later", () => {
  const own = `DECLARE EXTERNAL TABLE auth.users (id integer PRIMARY KEY, extra text);`;
  const expected = modelOf(own).externals!.tables![0]!;
  assert.deepEqual(usesOf(`CREATE TABLE a (u integer REFERENCES auth.users);\n${own}`), [
    {
      externals: { tables: [{ ...expected, columns: [expected.columns[0]!] }] },
      statement: 0,
    },
  ]);
});

test("uses of a combined replay carry the document and the statement", () => {
  const combined = dialect.combineSchemas!([
    parse(declarations),
    parse("CREATE TABLE a (id integer);\nCREATE TABLE b (r auth.role);"),
    parse("CREATE VIEW v AS SELECT id FROM auth.users;"),
  ]);
  const uses: ExternalUse[] = [];
  Effect.runSync(
    dialect.toDatabaseSchema(combined, "after", { onExternalUse: (use) => uses.push(use) }),
  );
  assert.deepEqual(uses, [
    { document: 1, externals: role, statement: 1 },
    { document: 2, externals: part([]), statement: 0 },
  ]);
});

test("the result and the diagnostics do not depend on the callback", () => {
  for (const sql of [
    `${declarations}
CREATE TABLE a (u uuid DEFAULT auth.uid() REFERENCES auth.users, r auth.role, s extensions.citext);
CREATE VIEW v AS SELECT u FROM a JOIN auth.users ON true;`,
    `CREATE TABLE a (u uuid REFERENCES auth.users (nope), r auth.missing);
CREATE VIEW v AS SELECT auth.missing() FROM auth.users;`,
  ]) {
    const read = (onExternalUse?: (use: ExternalUse) => void) =>
      Effect.runSync(
        Effect.result(
          toDatabaseSchema(parse(sql), "after", {
            externals: seed,
            ...(onExternalUse === undefined ? {} : { onExternalUse }),
          }),
        ),
      );
    const plain = read();
    const observed = read(() => {});
    assert.deepEqual(observed, plain);
    if (Result.isFailure(plain)) {
      assert.deepEqual(Result.getOrThrow(Result.flip(observed)), plain.failure);
    }
  }
});
