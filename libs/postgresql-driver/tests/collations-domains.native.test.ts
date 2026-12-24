// Collations and domains in the driver (ADR 0057 Decision 5.10, PGE-11-2-b): `inspectDatabase` reads
// them into the model the replay of the same SQL builds, in the canonical form; the fingerprint
// reads the texts and properties the canonical form drops; `extract` writes and replays them;
// `apply` still refuses `PREPARE` (ADR 0046 Decision 2.1). The environment variables of
// `native.test.ts` apply.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Effect } from "effect";
import type pg from "pg";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases, diffStructures } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";
import { canonicalDatabaseSchema, dialect } from "@uncutsql/postgresql";
import { nativeServer } from "@uncutsql/postgresql/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import { setUpTransaction } from "../src/connection.ts";
import { describeDifferences } from "../src/differences.ts";
import { applyMigrations, extract as extractOperation, inspectDatabase } from "../src/index.ts";
import { wholeScope } from "./whole-scope.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const cases: readonly (readonly [name: string, sql: string])[] = [
  ["an ICU collation", `CREATE COLLATION german (provider = icu, locale = 'de-u-co-phonebk')`],
  ["a libc collation", `CREATE COLLATION posix2 (provider = libc, locale = 'C')`],
  [
    "a libc collation with LC_COLLATE and LC_CTYPE",
    `CREATE COLLATION mixed (lc_collate = 'C', lc_ctype = 'POSIX')`,
  ],
  ["a builtin collation", `CREATE COLLATION fast (provider = builtin, locale = 'C.UTF-8')`],
  [
    "a nondeterministic collation with RULES",
    `CREATE COLLATION loose (provider = icu, locale = 'und', deterministic = false,
       rules = '&a < b')`,
  ],
  [
    "a collation FROM a predefined collation and from another",
    `CREATE COLLATION c_copy FROM "C"; CREATE COLLATION c_again FROM c_copy`,
  ],
  [
    "collations in a schema of their own",
    `CREATE SCHEMA app; CREATE COLLATION app.german (provider = icu, locale = 'de')`,
  ],
  [
    "a domain with a default, NOT NULL and checks",
    `CREATE DOMAIN positive AS integer DEFAULT 1 NOT NULL CHECK (VALUE > 0)`,
  ],
  [
    "named and derived CHECKs, one NOT VALID",
    `CREATE DOMAIN span AS integer CONSTRAINT lower_bound CHECK (VALUE >= 0) CHECK (VALUE < 100);
     ALTER DOMAIN span ADD CONSTRAINT later CHECK (VALUE <> 50) NOT VALID`,
  ],
  [
    "a domain over a domain, and an array domain",
    `CREATE DOMAIN positive AS integer CHECK (VALUE > 0);
     CREATE DOMAIN small AS positive CHECK (VALUE < 10);
     CREATE DOMAIN numbers AS integer[] CHECK (cardinality(VALUE) > 0);
     CREATE DOMAIN grid AS numeric(8, 2)[][]`,
  ],
  [
    "a domain with a collation, and one over an enum",
    `CREATE COLLATION german (provider = icu, locale = 'de');
     CREATE DOMAIN code AS text COLLATE "C" DEFAULT 'x';
     CREATE DOMAIN name_de AS text COLLATE german;
     CREATE TYPE mood AS ENUM ('ok', 'no');
     CREATE DOMAIN good AS mood DEFAULT 'ok'`,
  ],
  [
    "a table column of a domain type, and an array of it",
    `CREATE SCHEMA app;
     CREATE DOMAIN app.positive AS integer CHECK (VALUE > 0);
     CREATE TABLE t (id app.positive PRIMARY KEY, more app.positive[], note text)`,
  ],
];

/** The model `inspectDatabase` reads, in the canonical form of `canonicalDatabaseSchema`. */
const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await wholeScope(client);
  const read = await Effect.runPromise(inspectDatabase(client, scope));
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

for (const [name, sql] of cases) {
  native(`inspect reads like replay: ${name}`, () =>
    server.withDatabase(async (client) => {
      // A comment is not a statement of a migration, but the catalog holds it.
      await client.query(sql);
      const read = await inspectedModel(client);
      const replayed = await canonicalReplayed(sql);
      assert.deepEqual(read.collations, replayed.collations);
      assert.deepEqual(read.domains, replayed.domains);
      assert.deepEqual(read.tables, replayed.tables);
      const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
      assert.deepEqual(diff.changes, []);
    }),
  );
}

/** The canonical replay of `sql`, the model `inspectedModel` is compared with. */
const canonicalReplayed = async (sql: string): Promise<DatabaseSchema> =>
  Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await wholeScope(client);
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("a comment on a domain or a collation is read", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE DOMAIN positive AS integer; CREATE COLLATION c1 FROM "C";
      COMMENT ON DOMAIN positive IS 'above zero'; COMMENT ON COLLATION c1 IS 'a copy'`);
    const read = await inspectedModel(client);
    assert.deepEqual(
      read.domains?.map((item) => item.comment),
      ["above zero"],
    );
    assert.deepEqual(
      read.collations?.map((item) => item.comment),
      ["a copy"],
    );
  }),
);

native("a hand-made change of a domain or a collation changes the fingerprint", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE DOMAIN positive AS integer DEFAULT 1 CHECK (VALUE > 0);
      CREATE COLLATION german (provider = icu, locale = 'de')`);
    const before = await fingerprintOf(client);
    assert.deepEqual(describeDifferences(before, await fingerprintOf(client)), []);
    const changes: readonly [string, string][] = [
      ["ALTER DOMAIN positive DROP CONSTRAINT positive_check", "missing domain check constraint"],
      ["ALTER DOMAIN positive SET DEFAULT 2", "changed domain default public.positive.default"],
    ];
    for (const [statement, line] of changes) {
      await client.query(statement);
      const lines = describeDifferences(before, await fingerprintOf(client));
      assert.ok(
        lines.some((item) => item.includes(line)),
        `${statement}: ${lines.join("; ")}`,
      );
    }
    await client.query(`ALTER DOMAIN positive ADD CONSTRAINT extra CHECK (VALUE < 5)`);
    assert.ok(
      describeDifferences(before, await fingerprintOf(client)).some((line) =>
        line.includes("unexpected domain check constraint public.positive.extra"),
      ),
    );
    await client.query(
      `DROP COLLATION german; CREATE COLLATION german (provider = icu, locale = 'fr')`,
    );
    assert.ok(
      describeDifferences(before, await fingerprintOf(client)).some((line) =>
        line.startsWith("changed collation public.german.properties"),
      ),
    );
  }),
);

native("a database without domains and collations has no row for them in its fingerprint", () =>
  server.withDatabase(async (client) => {
    await client.query("CREATE TABLE t (a integer CHECK (a > 0)); CREATE TYPE m AS ENUM ('a')");
    const fingerprint = await fingerprintOf(client);
    assert.deepEqual(
      fingerprint.constraints.map((row) => row["type"]),
      ["c"],
    );
    assert.deepEqual(Object.keys(fingerprint).toSorted(), [
      "accessMethods",
      "casts",
      "columns",
      "comments",
      "constraints",
      "conversions",
      "defaultPrivileges",
      "enums",
      "extensions",
      "foreignData",
      "foreignTables",
      "functions",
      "identitySequences",
      "indexes",
      "languages",
      "operatorFamilies",
      "operators",
      "owners",
      "privileges",
      "publicationMembers",
      "publications",
      "relations",
      "schemas",
      "securityLabels",
      "sequences",
      "statistics",
      "subscriptions",
      "textSearch",
      "transforms",
      "triggers",
      "views",
    ]);
  }),
);

native("extract writes collations and domains, and the output replays", () =>
  server.withDatabase(async (client) => {
    await client.query(`CREATE COLLATION german (provider = icu, locale = 'de-u-co-phonebk');
      CREATE COLLATION loose (provider = icu, locale = 'und', deterministic = false, rules = '&a < b');
      CREATE COLLATION c1 (lc_collate = 'C', lc_ctype = 'C');
      CREATE DOMAIN positive AS integer DEFAULT 1 NOT NULL CONSTRAINT above CHECK (VALUE > 0);
      ALTER DOMAIN positive ADD CONSTRAINT below CHECK (VALUE < 100) NOT VALID;
      CREATE DOMAIN word AS text COLLATE german CHECK (VALUE <> '');
      CREATE DOMAIN small AS positive CHECK (VALUE < 10);
      CREATE TABLE t (id positive PRIMARY KEY, w word, s small[])`);
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extractOperation(url, { managedSchemas: ["public"] }));
    assert.deepEqual(
      result.parts.map(({ name }) => name),
      ["collations", "types", "public.t"],
    );
    const collations = result.parts.find(({ name }) => name === "collations")!.sql;
    assert.match(collations, /CREATE COLLATION public\.german \(PROVIDER = 'icu'/);
    assert.match(collations, /DETERMINISTIC = false, RULES = '&a < b'/);
    assert.match(collations, /LC_COLLATE = 'C', LC_CTYPE = 'C'/);
    const types = result.parts.find(({ name }) => name === "types")!.sql;
    assert.match(types, /CREATE DOMAIN public\.positive AS INTEGER DEFAULT 1/);
    assert.match(
      types,
      /ALTER DOMAIN public\.positive ADD CONSTRAINT below CHECK \(value < 100\) NOT VALID/,
    );
    await server.withDatabase(async (replayed) => {
      await replayed.query(result.parts.map(({ sql }) => sql).join("\n"));
      assert.deepEqual(await inspectedModel(replayed), await inspectedModel(client));
      assert.deepEqual(await fingerprintOf(replayed), await fingerprintOf(client));
    });
  }),
);

const source = (id: number, ...statements: readonly string[]): MigrationSource =>
  migrationSource({
    down: { reason: "Fixture has no rollback SQL." },
    id,
    up: ["BEGIN", ...statements, "COMMIT"].map((statement) => `${statement};\n`).join(""),
  });

const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(
          new Error(`Database schema differs (${stage}): ${JSON.stringify(diff.changes)}`),
        )
      : Effect.void,
  );

native("apply runs domains and collations, and refuses PREPARE before anything runs", async () => {
  await server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const model = await replayedModel(`CREATE SCHEMA app;
      CREATE COLLATION app.german (provider = icu, locale = 'de');
      CREATE DOMAIN app.word AS text COLLATE app.german CHECK (VALUE <> '')`);
    await Effect.runPromise(
      applyMigrations(
        url,
        [
          source(
            1,
            "CREATE SCHEMA app",
            "CREATE COLLATION app.german (provider = icu, locale = 'de')",
            "CREATE DOMAIN app.word AS text COLLATE app.german CHECK (VALUE <> '')",
          ),
        ],
        model,
        verify,
      ),
    );
    const { rows } = await client.query("SELECT 1 FROM pg_type WHERE typname = 'word'");
    assert.equal(rows.length, 1);
  });
  await server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const migrations = [source(1, "CREATE SCHEMA app", "PREPARE p AS SELECT 1")];
    await assert.rejects(
      Effect.runPromise(
        applyMigrations(url, migrations, await replayedModel("CREATE SCHEMA app;"), verify),
      ),
      /statement 3 is not allowed in a migration: PREPARE p AS SELECT 1/,
    );
    const { rows } = await client.query("SELECT 1 FROM pg_namespace WHERE nspname = 'app'");
    assert.equal(rows.length, 0);
  });
});
