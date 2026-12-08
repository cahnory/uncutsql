// Probes behind ADR 0048 D5: which collations compare byte for byte, and what a length counts.
// Results are tabled in `DEVELOPMENT.md`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const nondeterministic =
  "CREATE COLLATION nd (provider = icu, locale = 'und-u-ks-level2', deterministic = false)";

/** `'a' = 'A'`, and a precomposed `é` against its decomposed form. */
const equalities = async (client: Client, collation: string) =>
  (
    await values(
      client,
      `SELECT 'a' = 'A' COLLATE ${collation}, U&'\\00E9' = U&'e\\0301' COLLATE ${collation}`,
    )
  )[0];

export const collationTests = (native: Native, server: NativeServer): void => {
  native("collation probe: default, C and POSIX compare byte for byte", () =>
    server.withDatabase(async (client) => {
      for (const collation of ['"default"', '"C"', '"POSIX"']) {
        assert.deepEqual(await equalities(client, collation), [false, false], collation);
      }
      await client.query(nondeterministic);
      assert.deepEqual(await equalities(client, "nd"), [true, true]);
    }),
  );

  native("collation probe: a database default collation stays deterministic", () =>
    server.withDatabase(async (client) => {
      const name = `uncutsql_collation_${process.pid}`;
      await client.query(
        `CREATE DATABASE ${name} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu
         ICU_LOCALE 'und-u-ks-level2' LOCALE 'C'`,
      );
      try {
        const other = new (client.constructor as new (config: object) => Client)({
          database: name,
          host: client.host,
          password: client.password,
          port: client.port,
          user: client.user,
        });
        await other.connect();
        try {
          assert.deepEqual(await equalities(other, '"default"'), [false, false]);
        } finally {
          await other.end();
        }
      } finally {
        await client.query(`DROP DATABASE ${name}`);
      }
    }),
  );

  native("collation probe: a length counts characters under any collation", () =>
    server.withDatabase(async (client) => {
      await client.query(nondeterministic);
      for (const collation of ['"default"', '"C"', '"POSIX"', "nd"]) {
        await client.query(
          `DROP TABLE IF EXISTS t; CREATE TABLE t (v varchar(3) COLLATE ${collation})`,
        );
        await client.query("INSERT INTO t VALUES ('é€😀')");
        await assert.rejects(
          client.query("INSERT INTO t VALUES ('é€😀é')"),
          { code: "22001" },
          collation,
        );
      }
    }),
  );

  native("collation probe: ICU case mapping may lengthen a value", () =>
    server.withDatabase(async (client) => {
      assert.deepEqual(
        await values(
          client,
          `SELECT char_length(upper('ß' COLLATE "und-x-icu")),
             char_length(lower('İ' COLLATE "und-x-icu")), char_length(upper('ß' COLLATE "C"))`,
        ),
        [[2, 2, 1]],
      );
    }),
  );
};
