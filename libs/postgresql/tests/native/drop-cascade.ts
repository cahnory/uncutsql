// `DROP … CASCADE` (ADR 0056 Decision 9): for each kind of dependent, the catalog that remains after
// PostgreSQL runs the script equals the catalog of the statements of the replayed model, and the
// same drop without `CASCADE` is refused by both. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema, toDatabaseSchema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const schemaDocument = document(schema, trivia);

/** The statements of the model that replaying `sql` gives. */
export const fromModel = (sql: string): string =>
  Effect.runSync(
    Effect.gen(function* () {
      const model = yield* toDatabaseSchema(yield* schemaDocument.decode(sql));
      return yield* schemaDocument.encode(yield* fromDatabaseSchema(model));
    }),
  );

const touch = `CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';`;

interface Case {
  /** The statement that drops, with `CASCADE`. */
  readonly drop: string;
  readonly name: string;
  readonly setup: string;
}

const cases: readonly Case[] = [
  {
    drop: "DROP TABLE p CASCADE",
    name: "DROP TABLE drops the views that read it, their readers and their triggers",
    setup: `${touch} CREATE TABLE p (id integer PRIMARY KEY);
      CREATE VIEW v AS SELECT id FROM p; CREATE VIEW w AS SELECT id FROM v;
      CREATE MATERIALIZED VIEW m AS SELECT id FROM w;
      CREATE TRIGGER y INSTEAD OF INSERT ON w FOR EACH ROW EXECUTE FUNCTION touch();`,
  },
  {
    drop: "DROP TABLE p, q CASCADE",
    name: "DROP TABLE drops the foreign keys of other tables, not the tables",
    setup: `CREATE TABLE p (id integer PRIMARY KEY); CREATE TABLE q (id integer PRIMARY KEY);
      CREATE TABLE c (p integer REFERENCES p, q integer REFERENCES q, r integer);`,
  },
  {
    drop: "DROP TABLE a CASCADE",
    name: "DROP TABLE drops the defaults that use a sequence it owns",
    setup: `CREATE TABLE a (n serial); CREATE TABLE b (n integer DEFAULT nextval('a_n_seq'), m integer);`,
  },
  {
    drop: "DROP INDEX p_code CASCADE",
    name: "DROP INDEX drops the foreign keys that need the unique index",
    setup: `CREATE TABLE p (code text); CREATE UNIQUE INDEX p_code ON p (code);
      CREATE TABLE c (q text REFERENCES p (code), r text);`,
  },
  {
    drop: "ALTER TABLE p DROP COLUMN b CASCADE",
    name: "DROP COLUMN drops the views that read the column and their readers",
    setup: `CREATE TABLE p (a integer, b integer);
      CREATE VIEW v AS SELECT b FROM p; CREATE VIEW w AS SELECT b FROM v;
      CREATE VIEW x AS SELECT a FROM p;`,
  },
  {
    drop: "ALTER TABLE p DROP COLUMN b CASCADE",
    name: "DROP COLUMN drops the foreign keys that reference the column",
    setup: `CREATE TABLE p (a integer, b integer UNIQUE);
      CREATE TABLE c (b integer REFERENCES p (b), a integer);`,
  },
  {
    drop: "ALTER TABLE p DROP COLUMN b CASCADE",
    name: "DROP COLUMN drops the generated columns that use it, with their readers",
    setup: `CREATE TABLE p (a integer, b integer, g integer GENERATED ALWAYS AS (b + 1) STORED);
      CREATE VIEW v AS SELECT g FROM p;`,
  },
  {
    drop: "ALTER TABLE p DROP COLUMN b CASCADE",
    name: "DROP COLUMN drops the triggers whose column list or WHEN uses it",
    setup: `${touch} CREATE TABLE p (a integer, b integer, c integer);
      CREATE TRIGGER x BEFORE UPDATE OF b ON p FOR EACH ROW EXECUTE FUNCTION touch();
      CREATE TRIGGER y BEFORE UPDATE ON p FOR EACH ROW WHEN (NEW.b > 0) EXECUTE FUNCTION touch();
      CREATE TRIGGER z BEFORE UPDATE OF c ON p FOR EACH ROW EXECUTE FUNCTION touch();`,
  },
  {
    drop: "ALTER TABLE a DROP COLUMN n CASCADE",
    name: "DROP COLUMN drops the defaults that use a sequence the column owns",
    setup: `CREATE TABLE a (n serial, o integer); CREATE TABLE b (n integer DEFAULT nextval('a_n_seq'));`,
  },
  {
    drop: "ALTER TABLE p DROP CONSTRAINT p_pkey CASCADE",
    name: "DROP CONSTRAINT drops the foreign keys that need a primary key",
    setup: `CREATE TABLE p (id integer PRIMARY KEY, code text);
      CREATE TABLE c (id integer PRIMARY KEY, p integer REFERENCES p);`,
  },
  {
    drop: "ALTER TABLE p DROP CONSTRAINT p_code_key CASCADE",
    name: "DROP CONSTRAINT drops the foreign keys that need a unique constraint",
    setup: `CREATE TABLE p (id integer, code text UNIQUE);
      CREATE TABLE c (q text REFERENCES p (code), r text);`,
  },
  {
    drop: "DROP SEQUENCE s CASCADE",
    name: "DROP SEQUENCE drops the defaults that use it",
    setup: `CREATE SEQUENCE s; CREATE TABLE t (a bigint NOT NULL DEFAULT nextval('s'), b integer);`,
  },
  {
    drop: "DROP SEQUENCE IF EXISTS missing, s, r CASCADE",
    name: "DROP SEQUENCE drops a list, the views that read it and their readers",
    setup: `CREATE SEQUENCE s; CREATE SEQUENCE r; CREATE SEQUENCE keep;
      CREATE VIEW v AS SELECT last_value FROM s; CREATE VIEW w AS SELECT last_value FROM v;
      CREATE TABLE t (a bigint DEFAULT nextval('r'), b bigint DEFAULT nextval('keep'));`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops its tables, views, sequences, types, functions and comments",
    setup: `CREATE SCHEMA s; COMMENT ON SCHEMA s IS 'x';
      CREATE TABLE s.t (a integer PRIMARY KEY, b integer); CREATE INDEX ON s.t (b);
      COMMENT ON TABLE s.t IS 'y'; CREATE VIEW s.v AS SELECT a FROM s.t;
      CREATE MATERIALIZED VIEW s.m AS SELECT b FROM s.t; CREATE SEQUENCE s.q;
      CREATE TYPE s.e AS ENUM ('a'); CREATE DOMAIN s.d AS integer; CREATE TYPE s.c AS (x integer);
      CREATE FUNCTION s.f() RETURNS integer LANGUAGE sql AS 'select 1'; CREATE TABLE keep (a integer);`,
  },
  {
    drop: "DROP SCHEMA s, r CASCADE",
    name: "DROP SCHEMA drops a list of schemas",
    setup: `CREATE SCHEMA s; CREATE SCHEMA r; CREATE SCHEMA keep;
      CREATE TABLE s.t (a integer PRIMARY KEY); CREATE TABLE r.t (a integer REFERENCES s.t (a)); CREATE TABLE keep.t (a integer);`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops the views that read its tables, and their readers",
    setup: `CREATE SCHEMA s; CREATE TABLE s.p (id integer);
      CREATE VIEW v AS SELECT id FROM s.p; CREATE VIEW w AS SELECT id FROM v;
      CREATE MATERIALIZED VIEW m AS SELECT id FROM w; CREATE TABLE keep (a integer);`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops the foreign keys that reference its tables",
    setup: `CREATE SCHEMA s; CREATE TABLE s.p (id integer PRIMARY KEY);
      CREATE TABLE c (p integer REFERENCES s.p, q integer);`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops the defaults that use its sequences",
    setup: `CREATE SCHEMA s; CREATE SEQUENCE s.q; CREATE TABLE t (n integer DEFAULT nextval('s.q'), m integer);`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops the triggers that call its functions",
    setup: `CREATE SCHEMA s; CREATE FUNCTION s.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TABLE t (a integer);
      CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION s.touch();`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops the defaults, checks, generated columns and indexes that call its functions",
    setup: `CREATE SCHEMA s; CREATE FUNCTION s.f() RETURNS integer IMMUTABLE LANGUAGE sql AS 'select 1';
      CREATE TABLE t (a integer, b integer DEFAULT s.f(), CONSTRAINT ck CHECK (s.f() > a),
        g integer GENERATED ALWAYS AS (a + s.f()) STORED);
      CREATE INDEX i ON t ((a + s.f())); CREATE INDEX j ON t (a);`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops the views and functions that call its functions",
    setup: `CREATE SCHEMA s; CREATE FUNCTION s.f() RETURNS integer LANGUAGE sql AS 'select 1';
      CREATE VIEW v AS SELECT s.f() AS n; CREATE FUNCTION g() RETURNS integer LANGUAGE sql RETURN s.f();
      CREATE TABLE t (a integer);`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops the columns that have its enum, domain or composite types",
    setup: `CREATE SCHEMA s; CREATE TYPE s.e AS ENUM ('a'); CREATE DOMAIN s.d AS integer;
      CREATE TYPE s.c AS (x integer);
      CREATE TABLE t (a integer, e s.e, d s.d, c s.c, f integer DEFAULT 1);`,
  },
  {
    drop: "DROP FUNCTION f(integer) CASCADE",
    name: "DROP FUNCTION drops the defaults, checks, generated columns and indexes that call it",
    setup: `CREATE FUNCTION f(x integer) RETURNS integer IMMUTABLE LANGUAGE sql AS 'select x';
      CREATE TABLE t (a integer, b integer DEFAULT f(1), CONSTRAINT ck CHECK (f(a) > 0),
        g integer GENERATED ALWAYS AS (f(a)) STORED);
      CREATE INDEX i ON t ((f(a))); CREATE INDEX j ON t (a);`,
  },
  {
    drop: "DROP FUNCTION gs_support(internal) CASCADE",
    name: "DROP FUNCTION drops the routines that name it as their SUPPORT function",
    setup: `CREATE FUNCTION gs_support(internal) RETURNS internal LANGUAGE internal AS 'generate_series_int4_support';
      CREATE FUNCTION gs(integer, integer) RETURNS SETOF integer LANGUAGE internal IMMUTABLE STRICT SUPPORT gs_support AS 'generate_series_int4';`,
  },
  {
    drop: "DROP FUNCTION f CASCADE",
    name: "DROP FUNCTION drops the triggers and the views that use it, and their readers",
    setup: `CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE FUNCTION h() RETURNS integer LANGUAGE sql AS 'select 1';
      CREATE TABLE t (a integer); CREATE TRIGGER x BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION f();
      CREATE VIEW v AS SELECT h() AS n; CREATE VIEW w AS SELECT n FROM v;`,
  },
  {
    drop: "DROP FUNCTION IF EXISTS missing(), h(integer), k CASCADE",
    name: "DROP FUNCTION drops a list and the routines whose BEGIN ATOMIC bodies call it",
    setup: `CREATE FUNCTION h(x integer) RETURNS integer LANGUAGE sql AS 'select x';
      CREATE FUNCTION k() RETURNS integer LANGUAGE sql AS 'select 1';
      CREATE FUNCTION g() RETURNS integer LANGUAGE sql BEGIN ATOMIC SELECT h(1); END;
      CREATE PROCEDURE p() LANGUAGE sql BEGIN ATOMIC SELECT k(); END;
      CREATE FUNCTION keep() RETURNS integer LANGUAGE sql RETURN 1;`,
  },
  {
    drop: "DROP ROUTINE f(integer) CASCADE",
    name: "DROP ROUTINE drops the defaults of a function of any kind",
    setup: `CREATE FUNCTION f(x integer) RETURNS integer IMMUTABLE LANGUAGE sql AS 'select x';
      CREATE TABLE t (a integer DEFAULT f(1), b integer);`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops the functions that use its types",
    setup: `CREATE SCHEMA s; CREATE TYPE s.e AS ENUM ('a');
      CREATE FUNCTION g(x s.e) RETURNS integer LANGUAGE sql AS 'select 1'; CREATE TABLE t (a integer);`,
  },
  {
    drop: "DROP SCHEMA s CASCADE",
    name: "DROP SCHEMA drops its collations and extensions",
    setup: `CREATE SCHEMA s; CREATE COLLATION s.c (provider = icu, locale = 'und');
      CREATE EXTENSION citext SCHEMA s; CREATE TABLE t (a integer);`,
  },
];

const refusalOf = (client: { query: (sql: string) => Promise<unknown> }, sql: string) =>
  client.query(sql).then(
    () => assert.fail(`${sql} was accepted`),
    (error: unknown) => error as { code: string; message: string },
  );

export const dropCascadeTests = (native: Native, server: NativeServer): void => {
  for (const { drop, name, setup } of cases) {
    native(`${name}: the remaining catalog is PostgreSQL's`, async () => {
      const remaining = await server.withDatabase(async (client) => {
        await client.query(setup);
        await client.query(drop);
        return catalogSnapshot(client);
      });
      const replayed = fromModel(`${setup}\n${drop};`);
      const rebuilt = await server.withDatabase(async (client) => {
        await client.query(replayed);
        return catalogSnapshot(client);
      });
      assert.deepEqual(rebuilt, remaining);
    });

    native(`${name}: without CASCADE both refuse`, () =>
      server.withDatabase(async (client) => {
        await client.query(setup);
        const plain = drop.replace(" CASCADE", "");
        assert.equal((await refusalOf(client, plain)).code, "2BP01");
        const error = (await Effect.runPromise(
          Effect.flip(
            Effect.flatMap(dialect.parse(`${setup}\n${plain};`), (ast) =>
              dialect.toDatabaseSchema(ast, "after"),
            ),
          ),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          ["DependentObject"],
        );
      }),
    );
  }

  native("DROP INDEX CONCURRENTLY … CASCADE is refused by PostgreSQL and the replay alike", () =>
    server.withDatabase(async (client) => {
      const setup = "CREATE TABLE t (a integer); CREATE INDEX i ON t (a);";
      await client.query(setup);
      const refusal = await refusalOf(client, "DROP INDEX CONCURRENTLY i CASCADE");
      assert.equal(refusal.code, "0A000");
      const error = (await Effect.runPromise(
        Effect.flip(
          Effect.flatMap(dialect.parse(`${setup}\nDROP INDEX CONCURRENTLY i CASCADE;`), (ast) =>
            dialect.toDatabaseSchema(ast, "after"),
          ),
        ),
      )) as SchemaDiffError;
      assert.deepEqual(
        error.diagnostics.map((item) => [item.code, item.message]),
        [["IncompatibleChange", `DROP INDEX public.i: ${refusal.message}`]],
      );
    }),
  );

  /** The diagnostics that replaying `sql` gives, as code and message. */
  const diagnosticsOf = async (sql: string) =>
    (
      (await Effect.runPromise(
        Effect.flip(
          Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
        ),
      )) as SchemaDiffError
    ).diagnostics.map((item) => [item.code, item.message]);

  native(
    "DROP SCHEMA public is refused with objects, and with CASCADE drops them, as PostgreSQL does",
    () =>
      server.withDatabase(async (client) => {
        const setup = "CREATE TABLE t (a integer); CREATE VIEW v AS SELECT a FROM t;";
        await client.query(setup);
        assert.equal((await refusalOf(client, "DROP SCHEMA public")).code, "2BP01");
        assert.deepEqual(
          (await diagnosticsOf(`${setup} DROP SCHEMA public;`)).map(([code]) => code),
          ["DependentObject"],
        );
        await client.query("DROP SCHEMA public CASCADE");
        assert.deepEqual(
          await catalogSnapshot(client),
          await server.withDatabase(async (empty) => {
            await empty.query("DROP SCHEMA public");
            return catalogSnapshot(empty);
          }),
        );
        const model = Effect.runSync(
          Effect.flatMap(dialect.parse(`${setup} DROP SCHEMA public CASCADE;`), (ast) =>
            dialect.toDatabaseSchema(ast, "after"),
          ),
        );
        assert.deepEqual([model.namespaces, model.tables, model.views ?? []], [[], [], []]);
      }),
  );

  for (const create of [
    "CREATE TABLE t (a integer)",
    "CREATE VIEW v AS SELECT 1 AS a",
    "CREATE SEQUENCE q",
    "CREATE FUNCTION f() RETURNS integer LANGUAGE sql AS 'select 1'",
    "CREATE TYPE e AS ENUM ('a')",
    "CREATE TYPE c AS (x integer)",
    "CREATE DOMAIN d AS integer",
    "CREATE COLLATION c (provider = icu, locale = 'und')",
    "CREATE TABLE t AS SELECT 1 AS a",
    "CREATE EXTENSION citext",
  ]) {
    native(
      `${create} without public is refused with 3F000 by PostgreSQL and the replay alike`,
      () =>
        server.withDatabase(async (client) => {
          await client.query("DROP SCHEMA public");
          const refusal = await refusalOf(client, create);
          assert.equal(refusal.code, "3F000");
          assert.deepEqual(await diagnosticsOf(`DROP SCHEMA public; ${create};`), [
            ["UndeclaredNamespace", refusal.message],
          ]);
        }),
    );
  }

  native("CREATE SCHEMA public brings public back, and an unqualified name resolves", () =>
    server.withDatabase(async (client) => {
      const sql = "DROP SCHEMA public; CREATE SCHEMA public; CREATE TABLE t (a integer);";
      await client.query(sql);
      const model = Effect.runSync(
        Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
      );
      assert.deepEqual(
        [(model.namespaces ?? []).map((item) => item.name), model.tables.map((item) => item.name)],
        [["public"], ["t"]],
      );
    }),
  );
};
