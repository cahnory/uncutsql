// Owners in the driver (ADR 0074 Decision 11.3, PGP-08): `inspectDatabase` reads the owner of every
// kind as replay records it, the connected role never appears, the fingerprint reports an owner
// changed by hand, and `extract` writes the named owners with their declarations. The environment
// variables of `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import {
  diffDatabases,
  diffStructures,
  planDatabaseMigration,
  planDownMigration,
} from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import {
  canonicalDatabaseSchema,
  dialect,
  encodeMigration,
  lowerMigration,
} from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { applyMigrations, extract, inspectDatabase, rollbackMigration } from "../src/index.ts";
import { applyExtracted } from "./first-migration.ts";
import { wholeScope } from "./whole-scope.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inTransaction = async <A>(client: pg.Client, read: () => Promise<A>): Promise<A> => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const result = await read();
  await client.query("COMMIT");
  return result;
};

const inspected = (client: pg.Client) =>
  inTransaction(client, async () =>
    Effect.runPromise(inspectDatabase(client, await wholeScope(client))),
  );

const fingerprintOf = (client: pg.Client) =>
  inTransaction(client, async () =>
    Effect.runPromise(catalogFingerprint(client, await wholeScope(client))),
  );

const modelOf = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

const replayed = async (sql: string) =>
  Effect.runPromise(canonicalDatabaseSchema(await modelOf(sql)));

/** Every recorded owner of `model`, by the place that records it. */
const ownersOf = (model: DatabaseSchema): readonly string[] => {
  const found: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (typeof value !== "object" || value === null) {
      return;
    }
    const { identity, kind, name } = value as {
      identity?: { name: string; schema?: string };
      kind?: string;
      name?: string;
    };
    const label =
      identity === undefined && name === undefined
        ? path
        : `${path} ${kind ?? ""} ${identity?.schema ?? ""}.${identity?.name ?? name}`;
    for (const [key, item] of Object.entries(value)) {
      // A collation records its owner under `owner`; a sequence's is the column that owns it.
      if ((key === "postgresql:owner" || key === "owner") && typeof item === "string") {
        found.push(`${label}: ${item}`);
      } else {
        visit(item, Array.isArray(value) ? label : `${label}/${key}`);
      }
    }
  };
  visit(model, "");
  return found.toSorted();
};

const admin = "uncutsql_owners_admin";

const fn = (name: string, result: string, body: string) =>
  `CREATE FUNCTION ${name}(integer, integer) RETURNS ${result} LANGUAGE sql IMMUTABLE AS '${body}'`;

const objects = [
  "CREATE SCHEMA s",
  "CREATE TABLE t (a integer, b integer)",
  "CREATE TABLE p (a integer) PARTITION BY LIST (a)",
  "CREATE TABLE p1 PARTITION OF p FOR VALUES IN (1)",
  "CREATE VIEW v AS SELECT a FROM t",
  "CREATE MATERIALIZED VIEW mv AS SELECT a FROM t",
  "CREATE SEQUENCE seq",
  "CREATE TYPE mood AS ENUM ('ok')",
  "CREATE TYPE pair AS (x integer, y integer)",
  "CREATE TYPE span AS RANGE (subtype = integer)",
  "CREATE TYPE later",
  "CREATE DOMAIN positive AS integer",
  "CREATE COLLATION coll (provider = libc, locale = 'C')",
  fn("cmp", "integer", "SELECT $1 - $2"),
  fn("eq", "boolean", "SELECT $1 = $2"),
  "CREATE PROCEDURE proc() LANGUAGE sql AS 'SELECT 1'",
  "CREATE OPERATOR === (LEFTARG = integer, RIGHTARG = integer, FUNCTION = eq)",
  "CREATE OPERATOR FAMILY fam USING btree",
  "CREATE OPERATOR CLASS ops FOR TYPE integer USING btree FAMILY fam AS OPERATOR 3 ===, FUNCTION 1 cmp(integer, integer)",
  "CREATE FUNCTION cf(integer, integer, cstring, internal, integer, boolean) RETURNS integer LANGUAGE c AS '$libdir/utf8_and_iso8859_1', 'iso8859_1_to_utf8'",
  "CREATE CONVERSION conv FOR 'LATIN1' TO 'UTF8' FROM cf",
  "CREATE TEXT SEARCH DICTIONARY dict (TEMPLATE = simple)",
  "CREATE TEXT SEARCH CONFIGURATION config (PARSER = default)",
  "CREATE STATISTICS st ON a, b FROM t",
  "CREATE FOREIGN DATA WRAPPER w",
  "CREATE SERVER sv FOREIGN DATA WRAPPER w",
  "CREATE FOREIGN TABLE ft (a integer) SERVER sv",
  "CREATE PUBLICATION pub FOR TABLE t",
  "CREATE SUBSCRIPTION sub CONNECTION 'host=h dbname=d password=p' PUBLICATION a WITH (connect = false, slot_name = NONE)",
  "CREATE FUNCTION pl_handler() RETURNS language_handler LANGUAGE c AS '$libdir/plpgsql', 'plpgsql_call_handler'",
  "CREATE LANGUAGE pl HANDLER pl_handler",
];

/** Every ownable object of `objects`, but the wrapper, which only a superuser may own. */
const ownable = [
  "SCHEMA s",
  "TABLE t",
  "TABLE p",
  "TABLE p1",
  "VIEW v",
  "MATERIALIZED VIEW mv",
  "SEQUENCE seq",
  "TYPE mood",
  "TYPE pair",
  "TYPE span",
  "TYPE later",
  "DOMAIN positive",
  "COLLATION coll",
  "FUNCTION eq(integer, integer)",
  "PROCEDURE proc()",
  "OPERATOR === (integer, integer)",
  "OPERATOR FAMILY fam USING btree",
  "OPERATOR CLASS ops USING btree",
  "CONVERSION conv",
  "TEXT SEARCH DICTIONARY dict",
  "TEXT SEARCH CONFIGURATION config",
  "STATISTICS st",
  "SERVER sv",
  "FOREIGN TABLE ft",
  "PUBLICATION pub",
  "SUBSCRIPTION sub",
  "LANGUAGE pl",
];

const ownedBy = (role: string, wrapperRole: string) => [
  ...ownable.map((object) => `ALTER ${object} OWNER TO ${role}`),
  `ALTER FOREIGN DATA WRAPPER w OWNER TO ${wrapperRole}`,
];

const run = async (client: pg.Client, statements: readonly string[]) => {
  for (const statement of statements) {
    await client.query(statement);
  }
};

const withAdmin = async (client: pg.Client, body: () => Promise<void>) => {
  await client.query(`CREATE ROLE ${admin} SUPERUSER`);
  try {
    await body();
  } finally {
    await client.query("DROP SUBSCRIPTION IF EXISTS sub");
    await client.query(`REASSIGN OWNED BY ${admin} TO CURRENT_USER`);
    await client.query(`DROP ROLE ${admin}`);
  }
};

native("inspect equals replay for every kind with an owner, and without after CURRENT_USER", () =>
  server.withDatabase((client) =>
    withAdmin(client, async () => {
      const given = ownedBy("pg_monitor", admin);
      await run(client, [...objects, ...given]);
      const read = await inspected(client);
      const expected = await replayed(
        [`DECLARE EXTERNAL ROLE ${admin}`, ...objects, ...given].join(";\n"),
      );
      // One owner per object, and one for the class the family holds.
      assert.equal(ownersOf(read).length, given.length);
      assert.deepEqual(ownersOf(read), ownersOf(expected));
      assert.deepEqual(
        (await Effect.runPromise(diffStructures(dialect, read, expected))).changes,
        [],
      );

      await run(client, ownedBy("CURRENT_USER", "CURRENT_USER"));
      assert.deepEqual(ownersOf(await inspected(client)), []);
      const fingerprint = await fingerprintOf(client);
      assert.deepEqual(fingerprint.owners, []);
      const roles = Object.values(fingerprint).flatMap((rows) =>
        rows.flatMap((row) => (row["role"] ? [row["role"]] : [])),
      );
      assert.deepEqual(roles, []);
    }),
  ),
);

const sequences = async (client: pg.Client, sql: readonly string[]) => {
  await run(client, sql);
  const read = await inspected(client);
  const expected = await replayed(sql.join(";\n"));
  assert.deepEqual(ownersOf(read), ownersOf(expected));
  return read;
};

const serial = ["CREATE TABLE t (id serial)", "ALTER TABLE t OWNER TO pg_monitor"];

const sequenceOwner = async (client: pg.Client) =>
  (
    await client.query(
      "SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE relname = 't_id_seq'",
    )
  ).rows[0].o;

native("an owned sequence of another role's table records no owner", () =>
  server.withDatabase(async (client) => {
    const read = await sequences(client, serial);
    assert.equal(await sequenceOwner(client), "pg_monitor");
    assert.equal(read.sequences?.[0]?.definition["postgresql:owner"], undefined);
  }),
);

native("a sequence released by OWNED BY NONE keeps the table's owner", () =>
  server.withDatabase(async (client) => {
    const read = await sequences(client, [...serial, "ALTER SEQUENCE t_id_seq OWNED BY NONE"]);
    assert.equal(await sequenceOwner(client), "pg_monitor");
    assert.equal(read.sequences?.[0]?.definition["postgresql:owner"], "pg_monitor");
  }),
);

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

/** The generated files between the successive `schemas`, and the model of the last one. */
const chain = async (schemas: readonly string[]) => {
  const models = await Promise.all(["", ...schemas].map(modelOf));
  const encode = (
    migration: Parameters<typeof lowerMigration>[0],
    before: DatabaseSchema,
    after: DatabaseSchema,
  ) => Effect.runPromise(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));
  const files: MigrationSource[] = [];
  for (const [index, after] of models.slice(1).entries()) {
    const before = models[index]!;
    const up = planDatabaseMigration(await Effect.runPromise(diffDatabases(before, after)));
    const down = planDownMigration(up);
    assert.ok(typeof down !== "string", String(down));
    files.push(
      migrationSource({
        down: await encode(down, after, before),
        id: index + 1,
        up: await encode(up, before, after),
      }),
    );
  }
  return { desired: models.at(-1)!, files };
};

const table = "CREATE TABLE a (id integer PRIMARY KEY); CREATE TYPE mood AS ENUM ('ok')";
const given = `${table}; ALTER TABLE a OWNER TO pg_monitor; ALTER TYPE mood OWNER TO pg_monitor`;

const tableOwner = async (client: pg.Client) =>
  (
    await client.query(
      "SELECT tableowner = current_user AS own FROM pg_tables WHERE tablename = 'a'",
    )
  ).rows[0].own;

native("apply and down of ALTER OWNER verify, and an owner changed by hand is drift", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const next = `${given}; CREATE TABLE b (id integer)`;
    const { desired, files } = await chain([table, given, next]);
    const two = files.slice(0, 2);
    const owned = await modelOf(given);
    await Effect.runPromise(applyMigrations(url, two, owned, verify));
    assert.equal(await tableOwner(client), false);
    await Effect.runPromise(rollbackMigration(url, two, owned, verify));
    assert.equal(await tableOwner(client), true);
    await Effect.runPromise(applyMigrations(url, two, owned, verify));

    await client.query("ALTER TABLE a OWNER TO pg_read_all_data");
    await client.query("ALTER TYPE mood OWNER TO CURRENT_USER");
    const { message } = await Effect.runPromise(
      // The caller's model check runs first; without it, the catalog fingerprint names the roles.
      Effect.flip(applyMigrations(url, files, desired, () => Effect.void)),
    );
    assert.match(message, /changed table public\.a: role pg_read_all_data instead of pg_monitor/);
    assert.match(message, /changed type public\.mood: role none instead of pg_monitor/);
  }),
);

native("extract writes each named owner's declaration once and reads back", () =>
  server.withDatabase(async (client) => {
    await client.query("CREATE ROLE uncutsql_owners_named");
    try {
      await client.query(
        `CREATE TABLE a (id integer); CREATE TYPE mood AS ENUM ('ok');
         CREATE FOREIGN DATA WRAPPER w; CREATE SERVER sv FOREIGN DATA WRAPPER w;
         CREATE USER MAPPING FOR uncutsql_owners_named SERVER sv;
         ALTER TABLE a OWNER TO uncutsql_owners_named; ALTER TYPE mood OWNER TO uncutsql_owners_named;
         CREATE SEQUENCE s; ALTER SEQUENCE s OWNER TO pg_monitor`,
      );
      const url = (await server.cluster()).url(client.database!);
      const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
      assert.deepEqual(result.omitted, []);
      const written = result.parts.map((part) => part.sql).join("\n");
      assert.equal(written.match(/DECLARE EXTERNAL ROLE/g)?.length, 1);
      assert.match(written, /DECLARE EXTERNAL ROLE uncutsql_owners_named/);
      assert.match(written, /OWNER TO uncutsql_owners_named/);
      assert.match(written, /OWNER TO pg_monitor/);
      await server.withDatabase(async (empty) => {
        await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
        const { rows } = await empty.query(
          "SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE relname IN ('a', 's') ORDER BY relname",
        );
        assert.deepEqual(rows, [{ o: "uncutsql_owners_named" }, { o: "pg_monitor" }]);
      });
    } finally {
      await client.query("DROP OWNED BY uncutsql_owners_named CASCADE");
      await client.query("DROP ROLE uncutsql_owners_named");
    }
  }),
);

native("two databases migrated by two roles have equal canonical models", () =>
  server.withDatabase(async (client) => {
    await client.query("CREATE ROLE uncutsql_owners_other LOGIN SUPERUSER");
    try {
      const { desired, files } = await chain([given]);
      const cluster = await server.cluster();
      await Effect.runPromise(
        applyMigrations(cluster.url(client.database!), files, desired, verify),
      );
      await server.withDatabase(async (second) => {
        const url = new URL(cluster.url(second.database!));
        url.username = "uncutsql_owners_other";
        await Effect.runPromise(applyMigrations(url.href, files, desired, verify));
        await second.query("SET ROLE uncutsql_owners_other");
        const other = await inspected(second);
        const first = await inspected(client);
        assert.deepEqual(other, first);
        await second.query("RESET ROLE");
        await second.query("REASSIGN OWNED BY uncutsql_owners_other TO CURRENT_USER");
      });
    } finally {
      await client.query("DROP ROLE uncutsql_owners_other");
    }
  }),
);
