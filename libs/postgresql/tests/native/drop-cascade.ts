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
};
