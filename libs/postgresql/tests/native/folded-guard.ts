// Probes behind ADR 0049 Decision 5 (DMG-16-1): the forms that could abort a conversion on a value
// that does not fit. Facts only; results are tabled in `DEVELOPMENT.md`. Registered by
// `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";

import { dialect } from "../../src/index.ts";
import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import { conversions, parent, validated } from "./folded-guard-scripts.ts";
import type { NativeServer } from "./server.ts";

const replays = (migration: string): boolean =>
  Result.isSuccess(
    Effect.runSync(
      Effect.result(
        Effect.flatMap(Effect.forEach([parent, migration], dialect.parse), (documents) =>
          dialect.toDatabaseSchema(dialect.combineSchemas!(documents)),
        ),
      ),
    ),
  );

/** The columns with their types and generation, and the constraints of `t`. */
const structure = async (client: Client) => [
  ...(await values(
    client,
    `SELECT attname, format_type(atttypid, atttypmod), attgenerated FROM pg_attribute
     WHERE attrelid = 't'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
  )),
  ...(await values(client, "SELECT conname FROM pg_constraint WHERE conrelid = 't'::regclass")),
];

const rows = (client: Client) => values(client, "SELECT v FROM t ORDER BY v");

const fill = (client: Client, inserted: string) =>
  client.query(`DROP TABLE IF EXISTS t; ${parent} INSERT INTO t VALUES ${inserted}`);

/** `migration` fails with `error`, and its `ROLLBACK` restores the table. */
const aborts = async (
  client: Client,
  inserted: string,
  migration: string,
  error: { readonly code: string; readonly message: string },
) => {
  await fill(client, inserted);
  const before = [await structure(client), await rows(client)];
  await assert.rejects(client.query(migration), error);
  await assert.rejects(client.query("SELECT 1"), { code: "25P02" });
  await client.query("ROLLBACK");
  assert.deepEqual([await structure(client), await rows(client)], before);
};

const applies = async (
  client: Client,
  inserted: string,
  migration: string,
  expected: unknown[][],
) => {
  await fill(client, inserted);
  await client.query(migration);
  assert.deepEqual(await rows(client), expected);
  assert.deepEqual(await structure(client), [["v", "integer", ""]]);
};

const invalid = (value: string) => ({
  code: "22P02",
  message: `invalid input syntax for type integer: "${value}"`,
});

export const foldedGuardTests = (native: Native, server: NativeServer): void => {
  for (const [label, suffix] of [
    ["", "x"],
    [" naming the column", " does not fit public.t.v"],
  ] as const) {
    native(`folded guard probe: a non-constant erroring ELSE${label}`, () =>
      server.withDatabase(async (client) => {
        const guarded = conversions((column) => `(${column}::text || '${suffix}')::integer`);
        for (const migration of Object.values(guarded)) {
          await aborts(client, "('1'), ('12abc')", migration, invalid(`12abc${suffix}`));
          await applies(client, "('1'), ('2')", migration, [[1], [2]]);
          // `NULL || …` is `NULL`: the `ELSE` branch of a `NULL` value raises nothing.
          await applies(client, "(NULL)", migration, [[null]]);
          assert.ok(replays(migration), migration);
        }
      }),
    );
  }

  for (const [otherwise, error] of [
    ["'x'::integer", invalid("x")],
    ["('x'::text)::integer", invalid("x")],
    ["1 / 0", { code: "22012", message: "division by zero" }],
  ] as const) {
    native(`folded guard probe: the constant ELSE ${otherwise} fails with every row fitting`, () =>
      server.withDatabase(async (client) => {
        for (const migration of Object.values(conversions(() => otherwise))) {
          await aborts(client, "('1'), ('2')", migration, error);
          // No row at all: the `DELETE` joins the transaction the migration opens.
          await aborts(client, "('1'), ('2')", `DELETE FROM t; ${migration}`, error);
        }
      }),
    );
  }

  native("folded guard probe: a generation expression refuses a stable cast to text", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE s (z timestamptz)");
      await assert.rejects(
        client.query(
          "ALTER TABLE s ADD COLUMN n integer GENERATED ALWAYS AS ((z::text || 'x')::integer) STORED",
        ),
        { code: "42P17", message: "generation expression is not immutable" },
      );
    }),
  );

  native("folded guard probe: CHECK NOT VALID then VALIDATE", () =>
    server.withDatabase(async (client) => {
      for (const migration of Object.values(validated)) {
        await aborts(client, "('1'), ('12abc')", migration, {
          code: "23514",
          message: 'check constraint "fit: public.t.v" of relation "t" is violated by some row',
        });
        await applies(client, "('1'), ('2')", migration, [[1], [2]]);
        await applies(client, "(NULL)", migration, [[null]]);
        // The parser reads `NOT VALID` and `VALIDATE CONSTRAINT` (ADR 0056 Decision 8, PGT-05).
        assert.ok(replays(migration), migration);
      }
      // `VALIDATE` is a scan of its own, besides the conversion's.
      await fill(client, "('1')");
      const scans = async () =>
        Number(
          (
            await values(
              client,
              "SELECT seq_scan FROM pg_stat_xact_user_tables WHERE relname = 't'",
            )
          )[0]![0],
        );
      await client.query(`
        BEGIN;
        ALTER TABLE t ADD CONSTRAINT c CHECK (v <> '') NOT VALID;
      `);
      const added = await scans();
      await client.query("ALTER TABLE t VALIDATE CONSTRAINT c");
      assert.equal((await scans()) - added, 1);
      await client.query("ROLLBACK");
    }),
  );
};
