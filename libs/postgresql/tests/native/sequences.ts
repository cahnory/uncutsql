// `CREATE TEMPORARY | UNLOGGED SEQUENCE`, `ALTER SEQUENCE` with several options, `RESTART` and
// `OWNER TO` (ADR 0061 Decision 6.3, PGO-03-5): the replay gives PostgreSQL's catalog and its
// refusals carry PostgreSQL's messages. `DROP SEQUENCE … CASCADE` is in `drop-cascade.ts`.
// Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import type { SchemaDiffError } from "@uncutsql/core";

import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { replay, throughModel } from "./table-properties.ts";

/** The diagnostics, as code and message, that replaying `sql` gives. */
const refusals = async (sql: string) =>
  ((await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError).diagnostics.map(
    (item) => [item.code, item.message],
  );

export const sequenceTests = (native: Native, server: NativeServer): void => {
  native("an unlogged sequence is the model's, written back with SET UNLOGGED", () =>
    server.withDatabase(async (client) => {
      const sql = "CREATE UNLOGGED SEQUENCE u CACHE 3; CREATE SEQUENCE l";
      await client.query(sql);
      const direct = await catalogSnapshot(client);
      assert.deepEqual(
        await values(
          client,
          "SELECT relname, relpersistence FROM pg_class WHERE relkind = 'S' ORDER BY 1",
        ),
        [
          ["l", "p"],
          ["u", "u"],
        ],
      );
      const written = await throughModel(`${sql};`);
      assert.ok(written.includes("SET UNLOGGED"), written);
      await server.withDatabase(async (other) => {
        await other.query(written);
        assert.deepEqual(await catalogSnapshot(other), direct, written);
      });
    }),
  );

  native("a temporary sequence is in pg_temp and outside the model", () =>
    server.withDatabase(async (client) => {
      const sql =
        "CREATE SEQUENCE s; CREATE TEMP SEQUENCE s; CREATE TEMPORARY SEQUENCE IF NOT EXISTS t CACHE 2";
      await client.query(sql);
      assert.deepEqual(
        await values(
          client,
          `SELECT n.nspname ~ '^pg_temp_[0-9]+$', c.relname, c.relpersistence
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind = 'S' ORDER BY 2, 1`,
        ),
        [
          [false, "s", "p"],
          [true, "s", "t"],
          [true, "t", "t"],
        ],
      );
      // The bare name reads pg_temp first, as the replay's DROP does.
      await client.query("DROP SEQUENCE s");
      assert.deepEqual(
        await values(client, "SELECT relpersistence FROM pg_class WHERE relname = 's'"),
        [["p"]],
      );
      const model = await Effect.runPromise(replay(`${sql}; DROP SEQUENCE s`));
      assert.deepEqual(
        model.sequences!.map((item) => item.identity),
        [{ name: "s", schema: "public" }],
      );
      await assert.rejects(client.query("CREATE TEMP SEQUENCE public.x"), {
        code: "42P16",
        message: "cannot create temporary relation in non-temporary schema",
      });
      assert.deepEqual(await refusals("CREATE TEMP SEQUENCE public.x"), [
        [
          "InvalidTemporaryTable",
          "Temporary sequence public.x cannot be in schema public; PostgreSQL creates it in pg_temp",
        ],
      ]);
    }),
  );

  native("several options apply together, and RESTART is checked against the new bounds", () =>
    server.withDatabase(async (client) => {
      const setup = "CREATE SEQUENCE s AS integer MAXVALUE 10;";
      const alter =
        "ALTER SEQUENCE IF EXISTS s CACHE 5 AS bigint MAXVALUE 100 INCREMENT 2 RESTART WITH 50 NO CYCLE";
      await client.query(setup + alter);
      const direct = await catalogSnapshot(client);
      await server.withDatabase(async (other) => {
        await other.query(await throughModel(`${setup}${alter};`));
        assert.deepEqual(await catalogSnapshot(other), direct);
      });
      for (const [restart, message] of [
        ["RESTART WITH 0", "RESTART value (0) cannot be less than MINVALUE (1)"],
        ["RESTART 11", "RESTART value (11) cannot be greater than MAXVALUE (10)"],
      ] as const) {
        const sql = `CREATE SEQUENCE r MAXVALUE 10; ALTER SEQUENCE r ${restart}`;
        await assert.rejects(client.query(sql), { code: "22023", message });
        assert.deepEqual(await refusals(sql), [
          ["InvalidSequenceOptions", `ALTER SEQUENCE public.r: ${message}`],
        ]);
        await client.query("DROP SEQUENCE IF EXISTS r");
      }
      // A missing sequence is skipped.
      await client.query("ALTER SEQUENCE IF EXISTS missing RESTART");
    }),
  );

  native("OWNER TO sets the owner of a sequence, and an owned sequence refuses it", () =>
    server.withDatabase(async (client) => {
      const role = `sequence_owner_${process.pid}`;
      await client.query(`CREATE ROLE ${role}`);
      try {
        await client.query(`CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO ${role}`);
        assert.deepEqual(
          await values(
            client,
            "SELECT pg_get_userbyid(relowner) FROM pg_class WHERE relname = 's'",
          ),
          [[role]],
        );
        await client.query("ALTER SEQUENCE s OWNER TO CURRENT_USER");
        assert.deepEqual(
          await values(
            client,
            "SELECT pg_get_userbyid(relowner) = current_user FROM pg_class WHERE relname = 's'",
          ),
          [[true]],
        );
        const model = await Effect.runPromise(
          replay(`CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO ${role}`),
        );
        assert.equal(model.sequences![0]!.definition["postgresql:owner"], role);
        const owned = `CREATE TABLE t (a integer); CREATE SEQUENCE o OWNED BY t.a; ALTER SEQUENCE o OWNER TO ${role}`;
        const refusal = (await client.query(owned).then(
          () => assert.fail("OWNER TO of an owned sequence ran"),
          (error: unknown) => error,
        )) as { code: string; message: string };
        assert.equal(refusal.code, "0A000");
        assert.equal(refusal.message, 'cannot change owner of sequence "o"');
        assert.deepEqual(
          (await refusals(owned)).map(([code]) => code),
          ["IncompatibleChange"],
        );
      } finally {
        await client.query(`DROP SEQUENCE IF EXISTS s; DROP ROLE ${role}`);
      }
    }),
  );

  native("DROP SEQUENCE with IF EXISTS skips what is missing and refuses another relation", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (a integer); CREATE SEQUENCE s");
      await client.query("DROP SEQUENCE IF EXISTS missing, s");
      assert.deepEqual(await values(client, "SELECT count(*) FROM pg_class WHERE relname = 's'"), [
        ["0"],
      ]);
      await assert.rejects(client.query("DROP SEQUENCE IF EXISTS t"), {
        code: "42809",
        message: '"t" is not a sequence',
      });
    }),
  );
};
