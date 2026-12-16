// Probes behind ADR 0048 D5: which collations compare byte for byte, and what a length counts.
// Results are tabled in `DEVELOPMENT.md`. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { catalogSnapshot } from "./catalog.ts";
import { fromModel } from "./drop-cascade.ts";
import { values } from "./expand-contract.ts";
import type { Client, Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";
import { diagnosticsOf, refusalOf } from "./types.ts";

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

/**
 * What PostgreSQL 18.7 refuses (ADR 0057 Decision 8), with the code and the text of the diagnostic
 * that the replay gives.
 */
const refusals: readonly {
  readonly code: string;
  /** What PostgreSQL's message contains. */
  readonly contains: string;
  /** What the message of the replay contains instead, where it is not PostgreSQL's. */
  readonly replayed?: string;
  readonly sql: string;
  /** The SQLSTATE of PostgreSQL. */
  readonly state: string;
}[] = [
  {
    code: "DuplicateCollation",
    contains: 'collation "c" for encoding "UTF8" already exists',
    sql: "CREATE COLLATION c (locale = 'C'); CREATE COLLATION c (locale = 'C');",
    state: "42710",
  },
  {
    code: "DuplicateCollation",
    contains: 'collation "c" already exists',
    sql: "CREATE COLLATION c (provider = icu, locale = 'und'); CREATE COLLATION c (provider = icu, locale = 'und');",
    state: "42710",
  },
  {
    code: "DuplicateCollation",
    contains: 'collation "c" already exists',
    sql: 'CREATE COLLATION c FROM "C"; CREATE COLLATION c FROM "C";',
    state: "42710",
  },
  {
    code: "DuplicateCollation",
    contains: 'collation "d2" for encoding "UTF8" already exists in schema "public"',
    sql: "CREATE COLLATION d1 (locale = 'C'); CREATE COLLATION d2 (locale = 'C'); ALTER COLLATION d1 RENAME TO d2;",
    state: "42710",
  },
  {
    code: "UndeclaredCollation",
    contains: 'collation "nope" for encoding "UTF8" does not exist',
    sql: "DROP COLLATION nope;",
    state: "42704",
  },
  {
    code: "UndeclaredCollation",
    contains: 'collation "nope" for encoding "UTF8" does not exist',
    sql: "ALTER COLLATION nope REFRESH VERSION;",
    state: "42704",
  },
  {
    code: "UndeclaredCollation",
    contains: 'collation "s.nope" for encoding "UTF8" does not exist',
    sql: "CREATE SCHEMA s; CREATE TABLE t (a text COLLATE s.nope);",
    state: "42704",
  },
  {
    code: "UndeclaredCollation",
    contains: 'collation "s.nope" for encoding "UTF8" does not exist',
    sql: "CREATE SCHEMA s; CREATE COLLATION c FROM s.nope;",
    state: "42704",
  },
  {
    code: "InvalidDataType",
    contains: "collations are not supported by type integer",
    sql: 'CREATE TABLE t (a integer COLLATE "C");',
    state: "42804",
  },
  {
    code: "InvalidDataType",
    contains: "collations are not supported by type integer",
    sql: 'CREATE TYPE c AS (a integer COLLATE "C");',
    state: "42804",
  },
  {
    code: "InvalidDataType",
    contains: "collations are not supported by type integer",
    sql: 'CREATE TABLE t (a text); ALTER TABLE t ALTER COLUMN a TYPE integer COLLATE "C" USING 1;',
    state: "42804",
  },
  {
    code: "InvalidDataType",
    contains: "collations are not supported by type integer",
    sql: 'CREATE TABLE t (a integer); CREATE INDEX ON t (a COLLATE "C");',
    state: "42804",
  },
  {
    code: "IncompatibleChange",
    contains: 'parameter "locale" must be specified',
    sql: "CREATE COLLATION c (provider = icu);",
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: 'parameter "lc_ctype" must be specified',
    sql: "CREATE COLLATION c (lc_collate = 'C');",
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "unrecognized collation provider: nope",
    sql: "CREATE COLLATION c (provider = nope, locale = 'C');",
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "ICU rules cannot be specified unless locale provider is ICU",
    sql: "CREATE COLLATION c (locale = 'C', rules = '&a < b');",
    state: "42P17",
  },
  {
    code: "IncompatibleChange",
    contains: "nondeterministic collations not supported with this provider",
    sql: "CREATE COLLATION c (locale = 'C', deterministic = false);",
    state: "0A000",
  },
  {
    code: "IncompatibleChange",
    contains: 'invalid locale name "x" for builtin provider',
    sql: "CREATE COLLATION c (provider = builtin, locale = 'x');",
    state: "42809",
  },
  {
    code: "IncompatibleChange",
    contains: 'collation "default" cannot be copied',
    sql: 'CREATE COLLATION c FROM "default";',
    state: "42P17",
  },
  {
    code: "DependentObject",
    contains: "cannot drop collation e1 because other objects depend on it",
    replayed: "collation public.e1 is used by table public.t",
    sql: "CREATE COLLATION e1 (locale = 'C'); CREATE TABLE t (a text COLLATE e1); DROP COLLATION e1;",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop collation e2 because other objects depend on it",
    replayed: "collation public.e2 is used by domain public.d",
    sql: "CREATE COLLATION e2 (locale = 'C'); CREATE DOMAIN d text COLLATE e2; DROP COLLATION e2;",
    state: "2BP01",
  },
  {
    code: "DependentObject",
    contains: "cannot drop collation e3 because other objects depend on it",
    replayed: "collation public.e3 is used by type public.r",
    sql: "CREATE COLLATION e3 (locale = 'C'); CREATE TYPE r AS RANGE (subtype = text, collation = e3); DROP COLLATION e3;",
    state: "2BP01",
  },
];

/** A schema that uses every form of the statements, and the catalog it gives. */
const roundTrip = `CREATE SCHEMA app;
  CREATE COLLATION posix (lc_collate = 'POSIX', lc_ctype = 'POSIX');
  CREATE COLLATION app.nocase (provider = icu, locale = 'und-u-ks-level2', deterministic = false);
  CREATE COLLATION ruled (provider = icu, locale = 'und', rules = '&a < b');
  CREATE COLLATION fast (provider = builtin, locale = 'C.UTF8');
  CREATE COLLATION mixed (lc_collate = 'C', lc_ctype = 'POSIX');
  CREATE COLLATION copy FROM app.nocase;
  CREATE COLLATION copied FROM "C";
  CREATE COLLATION IF NOT EXISTS posix (lc_collate = 'POSIX', lc_ctype = 'POSIX');
  CREATE COLLATION old_name (locale = 'C');
  ALTER COLLATION old_name RENAME TO new_name;
  CREATE COLLATION moved (locale = 'C');
  ALTER COLLATION moved SET SCHEMA app;
  ALTER COLLATION posix REFRESH VERSION;
  CREATE COLLATION gone (locale = 'C');
  DROP COLLATION IF EXISTS gone, nothing;
  CREATE TABLE t (a text COLLATE app.nocase, b varchar(3) COLLATE posix, c text COLLATE "C", d text[] COLLATE app.moved);
  CREATE TYPE pair AS (x text COLLATE app.nocase, y text COLLATE ruled);
  CREATE INDEX t_a ON t (a COLLATE ruled, (b COLLATE fast));`;

export const collationTests = (native: Native, server: NativeServer): void => {
  for (const { code, contains, replayed, sql, state } of refusals) {
    native(`${sql} is refused with PostgreSQL's ${state}`, () =>
      server.withDatabase(async (client) => {
        const refusal = await refusalOf(client, sql);
        assert.equal(refusal.code, state);
        assert.ok(refusal.message.includes(contains), refusal.message);
        const found = await diagnosticsOf(sql);
        assert.deepEqual(
          found.map((item) => item.code),
          [code],
        );
        assert.ok(found[0]!.message.includes(replayed ?? contains), found[0]!.message);
      }),
    );
  }

  native("collations round-trip to the same catalog, columns and index terms included", () =>
    server.withDatabase(async (client) => {
      await client.query(roundTrip);
      const expected = await catalogSnapshot(client);
      assert.equal(expected.collations.length, 9);
      await server.withDatabase(async (other) => {
        await other.query(fromModel(roundTrip));
        assert.deepEqual(await catalogSnapshot(other), expected);
      });
    }),
  );

  native("a collation in use cannot be renamed or moved by the model; PostgreSQL follows", () =>
    server.withDatabase(async (client) => {
      const setup = "CREATE COLLATION e1 (locale = 'C'); CREATE TABLE t (a text COLLATE e1);";
      await client.query(setup);
      await client.query("ALTER COLLATION e1 RENAME TO e2");
      const found = await diagnosticsOf(`${setup} ALTER COLLATION e1 RENAME TO e2;`);
      assert.deepEqual(
        found.map((item) => item.code),
        ["DependentObject"],
      );
    }),
  );

  native("IF NOT EXISTS skips the existing collation, and the model reports a different one", () =>
    server.withDatabase(async (client) => {
      const setup = "CREATE COLLATION c (locale = 'C');";
      const again = "CREATE COLLATION IF NOT EXISTS c (locale = 'POSIX');";
      await client.query(setup);
      await client.query(again);
      const [existing] = (await catalogSnapshot(client)).collations as { lcCollate: string }[];
      assert.equal(existing!.lcCollate, "C");
      const found = await diagnosticsOf(`${setup} ${again}`);
      assert.deepEqual(
        found.map((item) => item.code),
        ["IgnoredIfNotExists"],
      );
    }),
  );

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
