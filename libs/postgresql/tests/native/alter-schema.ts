// `ALTER SCHEMA … RENAME TO` and `OWNER TO` (ADR 0061 Decision 6.2, PGO-03-4): the replay, written
// back by `fromDatabaseSchema`, gives PostgreSQL's catalog after the rename, and the refusals carry
// PostgreSQL's messages. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

/** Every kind a schema holds, read by objects of the schema and of `public`. */
const base = `CREATE SCHEMA s;
CREATE COLLATION s.c (locale = 'C');
CREATE TYPE s.mood AS ENUM ('a', 'b');
CREATE DOMAIN s.d AS integer CHECK (VALUE > 0);
CREATE FUNCTION s.f(m s.mood) RETURNS integer IMMUTABLE LANGUAGE sql RETURN 1;
CREATE SEQUENCE s.q;
CREATE TABLE s.t (id integer PRIMARY KEY DEFAULT nextval('s.q'), n text COLLATE s.c, m s.mood, k s.d CHECK (s.f(m) > 0), x serial);
CREATE INDEX t_n ON s.t (n);
CREATE TABLE public.o (t_id integer REFERENCES s.t (id), z bigint DEFAULT nextval('s.q'), m s.mood DEFAULT 'a');
CREATE VIEW s.v AS SELECT id, s.f(m) AS f FROM s.t;
CREATE VIEW public.w AS SELECT v.id, o.z FROM s.v JOIN public.o ON o.t_id = v.id;
CREATE FUNCTION s.touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TRIGGER tr BEFORE INSERT ON s.t FOR EACH ROW EXECUTE FUNCTION s.touch();
COMMENT ON SCHEMA s IS 'the schema';
COMMENT ON TABLE s.t IS 'the table';
COMMENT ON INDEX s.t_n IS 'the index';
COMMENT ON VIEW s.v IS 'the view';
COMMENT ON FUNCTION s.f(s.mood) IS 'the function';\n`;

const renames: readonly string[] = [
  "ALTER SCHEMA s RENAME TO r",
  "ALTER SCHEMA s RENAME TO r; INSERT INTO r.t (n, m, k) VALUES ('a', 'b', 1)",
  "ALTER SCHEMA s RENAME TO r; ALTER SCHEMA r RENAME TO s",
  "ALTER SCHEMA s RENAME TO r; CREATE SCHEMA s; CREATE TABLE s.t (a integer)",
];

export const alterSchemaTests = (native: Native, server: NativeServer): void => {
  for (const sql of renames) {
    native(`${sql}: the catalog is the model's, replayed and written back`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${sql}`);
        const direct = await catalogSnapshot(client);
        const written = await throughModel(`${base}${sql};`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(await catalogSnapshot(other), direct, written);
        });
      }),
    );
  }

  native("a schema rename is refused with PostgreSQL's messages", () =>
    server.withDatabase(async (client) => {
      await client.query(`${base}CREATE SCHEMA taken;`);
      for (const [sql, code, message] of [
        ["ALTER SCHEMA s RENAME TO taken", "DuplicateNamespace", 'schema "taken" already exists'],
        [
          "ALTER SCHEMA nope RENAME TO other",
          "UndeclaredNamespace",
          'schema "nope" does not exist',
        ],
      ] as const) {
        const refusal = (await client.query(sql).then(
          () => assert.fail(`${sql} ran`),
          (error: unknown) => error,
        )) as { message: string };
        assert.equal(refusal.message, message);
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${base}CREATE SCHEMA taken;\n${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          [code],
        );
        assert.ok(error.diagnostics[0]!.message.includes(message), error.diagnostics[0]!.message);
      }
      await assert.rejects(client.query("ALTER SCHEMA s RENAME TO pg_s"), {
        code: "42939",
        message: 'unacceptable schema name "pg_s"',
      });
    }),
  );

  native("renaming public leaves no schema to create in, as the replay does", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (a integer); ALTER SCHEMA public RENAME TO app");
      assert.deepEqual(
        await values(
          client,
          "SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relname = 't'",
        ),
        [["app"]],
      );
      await assert.rejects(client.query("CREATE TABLE u (a integer)"), {
        code: "3F000",
        message: "no schema has been selected to create in",
      });
      const model = await Effect.runPromise(
        replay("CREATE TABLE t (a integer); ALTER SCHEMA public RENAME TO app"),
      );
      assert.deepEqual(
        model.namespaces!.map((item) => item.name),
        ["app"],
      );
      assert.deepEqual(
        model.tables.map((item) => item.identity),
        [{ name: "t", schema: "app" }],
      );
    }),
  );

  native("OWNER TO a role and to a role word", () =>
    server.withDatabase(async (client) => {
      const role = `alter_schema_owner_${process.pid}`;
      await client.query(`CREATE ROLE ${role}`);
      try {
        await client.query(`CREATE SCHEMA s; ALTER SCHEMA s OWNER TO ${role}`);
        assert.deepEqual(
          await values(
            client,
            "SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 's'",
          ),
          [[role]],
        );
        await client.query("ALTER SCHEMA s OWNER TO CURRENT_USER");
        assert.deepEqual(
          await values(
            client,
            "SELECT pg_get_userbyid(nspowner) = current_user FROM pg_namespace WHERE nspname = 's'",
          ),
          [[true]],
        );
      } finally {
        await client.query(`DROP SCHEMA IF EXISTS s; DROP ROLE ${role}`);
      }
      const model = await Effect.runPromise(
        replay(`CREATE SCHEMA s; ALTER SCHEMA s OWNER TO ${role}`),
      );
      assert.equal(
        model.namespaces!.find((item) => item.name === "s")!.options!["postgresql:owner"],
        role,
      );
    }),
  );
};
