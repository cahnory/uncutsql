// `CREATE EXTENSION … CASCADE`, `ALTER EXTENSION … UPDATE` and `SET SCHEMA`, and `DROP EXTENSION`
// with lists, `IF EXISTS`, `CASCADE` and `RESTRICT` (ADR 0061 Decisions 13.1, 13.2, 13.5, 13.6,
// PGO-11-2): the replay, written back by `fromDatabaseSchema`, gives PostgreSQL's catalog, and the
// refusals match PostgreSQL's. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { extensionCatalog } from "../../src/model/extensions/catalog.ts";
import { languageExtensions } from "../../src/model/extensions/languages.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

/** Objects that use the types, functions and operator classes of two extensions. */
const base = `CREATE SCHEMA s;
CREATE EXTENSION citext;
CREATE EXTENSION pg_trgm;
CREATE TABLE t (id integer, a citext, b text);
CREATE TABLE only_a (a citext, z integer);
CREATE VIEW v AS SELECT id, a FROM t;
CREATE VIEW w AS SELECT id FROM t;
CREATE FUNCTION f(x citext) RETURNS integer LANGUAGE sql AS 'select 1';
CREATE TABLE u (n text);
CREATE INDEX u_n ON u USING gin (n gin_trgm_ops);
`;

/** `[sql, label]`: the statements run after `base`, whose catalog the replay must reproduce. */
const scripts: readonly string[] = [
  "DROP EXTENSION pg_trgm CASCADE",
  "DROP EXTENSION citext CASCADE",
  "DROP EXTENSION IF EXISTS citext, pg_trgm, nothing CASCADE",
  "DROP EXTENSION IF EXISTS nothing",
  "DROP EXTENSION IF EXISTS nothing, pg_trgm CASCADE",
  "DROP INDEX u_n; DROP EXTENSION pg_trgm RESTRICT; ALTER TABLE t DROP COLUMN a CASCADE; ALTER TABLE only_a DROP COLUMN a; DROP FUNCTION f(citext); DROP EXTENSION citext",
  "ALTER EXTENSION citext SET SCHEMA s",
  "ALTER EXTENSION citext SET SCHEMA public",
  "ALTER EXTENSION pg_trgm SET SCHEMA s; ALTER EXTENSION pg_trgm SET SCHEMA public",
  "ALTER EXTENSION citext UPDATE",
  "ALTER EXTENSION citext UPDATE TO '1.8'",
  "CREATE EXTENSION hstore CASCADE",
];

/** The extensions of the database, by name and schema. */
const extensionRows = async (client: { query: (sql: string) => Promise<{ rows: unknown[] }> }) =>
  (
    await client.query(
      `SELECT e.extname AS name, n.nspname AS schema FROM pg_extension e
      JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY 1`,
    )
  ).rows;

export const extensionTests = (native: Native, server: NativeServer): void => {
  for (const sql of scripts) {
    native(`${sql}: the catalog is the model's, replayed and written back`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${sql}`);
        const direct = [await catalogSnapshot(client), await extensionRows(client)];
        const written = await throughModel(`${base}${sql};`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          assert.deepEqual(
            [await catalogSnapshot(other), await extensionRows(other)],
            direct,
            written,
          );
        });
      }),
    );
  }

  native("an update without a version installs the default version of the catalog", () =>
    server.withDatabase(async (client) => {
      for (const entry of extensionCatalog.filter(
        ({ name }) => name === "citext" || name === "hstore",
      )) {
        const found = await client.query(
          "SELECT default_version FROM pg_available_extensions WHERE name = $1",
          [entry.name],
        );
        assert.equal(found.rows[0].default_version, entry.defaultVersion);
      }
      await client.query("CREATE EXTENSION citext VERSION '1.5'; ALTER EXTENSION citext UPDATE");
      const live = await client.query(
        "SELECT extversion FROM pg_extension WHERE extname = 'citext'",
      );
      const model = await Effect.runPromise(
        replay("CREATE EXTENSION citext VERSION '1.5'; ALTER EXTENSION citext UPDATE"),
      );
      assert.deepEqual(
        model.extensions?.filter((item) => item.name === "citext").map((item) => item.version),
        live.rows.map((row) => row.extversion),
      );
    }),
  );

  native("extensions the catalog does not list are accepted and recorded", () =>
    server.withDatabase(async (client) => {
      // `plpgsql` is the default entry; a contrib extension outside the catalog is a declaration.
      await client.query("CREATE EXTENSION tablefunc SCHEMA public");
      const model = await Effect.runPromise(replay("CREATE EXTENSION tablefunc SCHEMA public"));
      assert.deepEqual(model.extensions, [
        { name: "plpgsql" },
        { name: "tablefunc", schema: "public" },
      ]);
      await client.query("CREATE SCHEMA s; ALTER EXTENSION tablefunc SET SCHEMA s");
      const moved = await Effect.runPromise(
        replay(
          "CREATE SCHEMA s; CREATE EXTENSION tablefunc; ALTER EXTENSION tablefunc SET SCHEMA s",
        ),
      );
      assert.deepEqual(moved.extensions, [{ name: "plpgsql" }, { name: "tablefunc", schema: "s" }]);
      assert.deepEqual(await extensionRows(client), [
        { name: "plpgsql", schema: "pg_catalog" },
        { name: "tablefunc", schema: "s" },
      ]);
      await client.query("ALTER EXTENSION tablefunc UPDATE");
      const unpinned = await Effect.runPromise(
        replay("CREATE EXTENSION tablefunc VERSION '1.0'; ALTER EXTENSION tablefunc UPDATE"),
      );
      assert.deepEqual(unpinned.extensions, [
        { name: "plpgsql" },
        { name: "tablefunc", schema: "public" },
      ]);
    }),
  );

  native("SET SCHEMA is refused as PostgreSQL refuses it", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE SCHEMA s");
      // The schema is checked, then a move to the schema it is in is no change, then relocatability.
      await assert.rejects(client.query("ALTER EXTENSION plpgsql SET SCHEMA nowhere"), {
        code: "3F000",
        message: 'schema "nowhere" does not exist',
      });
      await client.query("ALTER EXTENSION plpgsql SET SCHEMA pg_catalog");
      await assert.rejects(client.query("ALTER EXTENSION plpgsql SET SCHEMA s"), {
        code: "0A000",
        message: 'extension "plpgsql" does not support SET SCHEMA',
      });
      await assert.rejects(client.query("ALTER EXTENSION citext SET SCHEMA s"), {
        code: "42704",
        message: 'extension "citext" does not exist',
      });
      const error = (await Effect.runPromise(
        Effect.flip(replay("CREATE EXTENSION citext; ALTER EXTENSION citext SET SCHEMA nowhere")),
      )) as SchemaDiffError;
      assert.deepEqual(
        error.diagnostics.map((item) => item.code),
        ["UndeclaredNamespace"],
      );
    }),
  );

  native("DROP EXTENSION is refused as PostgreSQL refuses it, all or none", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      for (const [sql, state, code] of [
        ["DROP EXTENSION citext", "2BP01", "DependentObject"],
        ["DROP EXTENSION pg_trgm", "2BP01", "DependentObject"],
        ["DROP EXTENSION IF EXISTS pg_trgm, citext", "2BP01", "DependentObject"],
        ["DROP EXTENSION citext, nothing", "42704", "UndeclaredExtension"],
        ["DROP EXTENSION nothing", "42704", "UndeclaredExtension"],
      ] as const) {
        await assert.rejects(client.query(sql), { code: state }, sql);
        const error = (await Effect.runPromise(
          Effect.flip(replay(`${base}${sql}`)),
        )) as SchemaDiffError;
        assert.deepEqual(
          error.diagnostics.map((item) => item.code),
          [code],
          sql,
        );
      }
      assert.deepEqual(await extensionRows(client), [
        { name: "citext", schema: "public" },
        { name: "pg_trgm", schema: "public" },
        { name: "plpgsql", schema: "pg_catalog" },
      ]);
    }),
  );

  native("plpgsql is refused as PostgreSQL refuses it (Decision 13.4)", () =>
    server.withDatabase(async (client) => {
      const body = "LANGUAGE plpgsql AS 'BEGIN END'";
      for (const [script, state, message, detail, code] of [
        [
          `CREATE FUNCTION f() RETURNS void ${body}; DROP EXTENSION plpgsql`,
          "2BP01",
          "cannot drop extension plpgsql because other objects depend on it",
          "function f() depends on language plpgsql",
          "DependentObject",
        ],
        [
          "DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql SCHEMA public",
          "0A000",
          'extension "plpgsql" must be installed in schema "pg_catalog"',
          undefined,
          undefined,
        ],
        [
          `DROP EXTENSION plpgsql; CREATE FUNCTION g() RETURNS void ${body}`,
          "42704",
          'language "plpgsql" does not exist',
          undefined,
          "UndeclaredExtension",
        ],
      ] as const) {
        await assert.rejects(
          client.query(script),
          (error: { code?: string; detail?: string; message?: string }) => {
            assert.equal(error.code, state, script);
            assert.equal(error.message, message, script);
            if (detail !== undefined) {
              assert.ok(error.detail?.includes(detail), script);
            }
            return true;
          },
          script,
        );
        const refused = (await Effect.runPromise(Effect.flip(replay(script)))) as SchemaDiffError;
        const [found] = refused.diagnostics;
        if (code !== undefined) {
          assert.equal(found?.code, code, script);
        }
        assert.ok(found?.message.includes(detail ?? message), `${script}: ${found?.message}`);
      }
    }),
  );

  // ADR 0073 Decision 15.3: with CASCADE, PostgreSQL ignores the schema of an extension whose control
  // file fixes it (`CreateExtensionInternal`, extension.c) and installs it there.
  native("CASCADE installs plpgsql in pg_catalog whatever SCHEMA says", () =>
    server.withDatabase(async (client) => {
      const script = "DROP EXTENSION plpgsql; CREATE EXTENSION plpgsql SCHEMA public CASCADE";
      await client.query(script);
      assert.deepEqual(await extensionRows(client), [{ name: "plpgsql", schema: "pg_catalog" }]);
      assert.deepEqual((await Effect.runPromise(replay(script))).extensions, [{ name: "plpgsql" }]);
    }),
  );

  // ADR 0073 Decisions 15.3 and 15.4: the refusal comes before the library is loaded, so it is
  // checked on every server that lists the extension.
  native(
    "a procedural language outside pg_catalog is refused as PostgreSQL refuses it",
    async (t) => {
      await server.withDatabase(async (client) => {
        const listed = (
          await client.query(
            "SELECT name FROM pg_available_extensions WHERE name = ANY($1) ORDER BY name",
            [languageExtensions.map(({ name }) => name)],
          )
        ).rows.map((row: { name: string }) => row.name);
        if (listed.length === 0) {
          t.skip("extension plperl is not available on this server");
          return;
        }
        for (const name of listed) {
          const script = `CREATE EXTENSION ${name} SCHEMA public`;
          const message = `extension "${name}" must be installed in schema "pg_catalog"`;
          await assert.rejects(client.query(script), { code: "0A000", message });
          await assert.rejects(client.query(`CREATE SCHEMA s; CREATE EXTENSION ${name} SCHEMA s`), {
            code: "0A000",
            message,
          });
          const refused = (await Effect.runPromise(Effect.flip(replay(script)))) as SchemaDiffError;
          assert.equal(refused.diagnostics[0]?.code, "IncompatibleChange", script);
          assert.ok(refused.diagnostics[0]?.message.includes(message), script);
          // With CASCADE the schema is ignored: the engine goes on to load the library, which a
          // server without the language pack cannot (58P01), and the model records no schema.
          const cascaded = `${script} CASCADE`;
          await client
            .query(cascaded)
            .then(() => undefined)
            .catch((error: { code?: string }) => assert.equal(error.code, "58P01", cascaded));
          assert.deepEqual((await Effect.runPromise(replay(cascaded))).extensions, [
            { name: "plpgsql" },
            { name },
          ]);
        }
      });
    },
  );
};
