// Text search objects in the driver (ADR 0073 Decisions 2.1 and 7, PGC-05-6): `inspectDatabase` reads
// the `pg_ts_parser`, `pg_ts_template`, `pg_ts_dict`, `pg_ts_config` and `pg_ts_config_map` rows of
// managed schemas that are not extension members as replay records them, the fingerprint covers
// them, a migration creates, changes and drops them in its transaction (the script allowlist takes
// `TEXT SEARCH`), and `extract` writes them back. The environment variables of `native.test.ts`
// apply. A numeric dictionary option is read back as text (PostgreSQL stores every value as text);
// the cases use text options.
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
import { applyMigrations, extract, inspectDatabase } from "../src/index.ts";
import { listUserNamespaces } from "../src/inspect.ts";
import { applyExtracted } from "./first-migration.ts";

const server = nativeServer();

const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const inspectedModel = async (client: pg.Client) => {
  await client.query("BEGIN");
  await Effect.runPromise(setUpTransaction(client));
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const read = await inspectDatabase(client, scope).pipe(Effect.runPromise);
  await client.query("COMMIT");
  return read;
};

const replayedModel = (sql: string) =>
  Effect.runPromise(Effect.flatMap(dialect.parse(sql), dialect.toDatabaseSchema));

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

const parser =
  "CREATE TEXT SEARCH PARSER p (START = prsd_start, GETTOKEN = prsd_nexttoken, END = prsd_end, LEXTYPES = prsd_lextype, HEADLINE = prsd_headline)";
const template = "CREATE TEXT SEARCH TEMPLATE t (INIT = dsimple_init, LEXIZE = dsimple_lexize)";
const dictionary = "CREATE TEXT SEARCH DICTIONARY d (TEMPLATE = t, Accept = false)";
const snowball = "CREATE TEXT SEARCH DICTIONARY snow (TEMPLATE = snowball, Language = english)";
const configuration = "CREATE TEXT SEARCH CONFIGURATION c (PARSER = p)";
const mappings = [
  "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR asciiword, word WITH snow, simple",
  "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR email WITH d",
];
const all = [parser, template, dictionary, snowball, configuration, ...mappings];

native("inspect reads like replay", () =>
  server.withDatabase(async (client) => {
    const sql = `${all.join(";\n")};
      CREATE SCHEMA s; CREATE TEXT SEARCH CONFIGURATION s.copied (COPY = english)`;
    await client.query(sql);
    const read = await inspectedModel(client);
    const replayed = await Effect.runPromise(canonicalDatabaseSchema(await replayedModel(sql)));
    assert.equal((read.textSearch ?? []).length, 6);
    assert.deepEqual(read.textSearch, replayed.textSearch);
    const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
    assert.deepEqual(diff.changes, []);
  }),
);

native("a database without text search objects has none in its model", () =>
  server.withDatabase(async (client) => {
    assert.equal((await inspectedModel(client)).textSearch, undefined);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers functions, options, mappings and the owner", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const first = await fingerprintOf(client);
    assert.deepEqual(
      first.textSearch.map((row) => [row["kind"], row["name"], row["role"]]),
      [
        ["configuration", "c", null],
        ["dictionary", "d", null],
        ["dictionary", "snow", null],
        ["parser", "p", null],
        ["template", "t", null],
      ],
    );
    await client.query("ALTER TEXT SEARCH DICTIONARY d OWNER TO pg_read_all_data");
    await client.query("ALTER TEXT SEARCH DICTIONARY snow (Language = dutch)");
    await client.query("ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR email");
    const second = (await fingerprintOf(client)).textSearch;
    for (const name of ["d", "snow", "c"]) {
      const was = first.textSearch.find((row) => row["name"] === name);
      assert.notDeepEqual(
        second.find((row) => row["name"] === name),
        was,
        name,
      );
    }
  }),
);

native("apply creates, alters and drops text search objects and compares the catalog rows", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT 'dictionary' AS kind, dictname AS name, dictinitoption AS detail FROM pg_ts_dict
             WHERE dictnamespace = 'public'::regnamespace
           UNION ALL SELECT 'configuration', cfgname,
             (SELECT count(*)::text FROM pg_ts_config_map WHERE mapcfg = c.oid)
             FROM pg_ts_config c WHERE cfgnamespace = 'public'::regnamespace ORDER BY 1, 2`,
        )
      ).rows;
    const first = [parser, template, snowball, configuration, mappings[0]!];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await replayedModel(first.join(";\n")), verify),
    );
    assert.deepEqual(await rows(), [
      { detail: "4", kind: "configuration", name: "c" },
      { detail: "language = 'english'", kind: "dictionary", name: "snow" },
    ]);
    const change = [
      "ALTER TEXT SEARCH DICTIONARY snow (Language = dutch)",
      "ALTER TEXT SEARCH CONFIGURATION c DROP MAPPING FOR word",
      dictionary,
    ];
    const second = [
      parser,
      template,
      dictionary,
      "CREATE TEXT SEARCH DICTIONARY snow (TEMPLATE = snowball, Language = dutch)",
      configuration,
      "ALTER TEXT SEARCH CONFIGURATION c ADD MAPPING FOR asciiword WITH snow, simple",
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change)],
        await replayedModel(second.join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), [
      { detail: "2", kind: "configuration", name: "c" },
      { detail: "accept = 'false'", kind: "dictionary", name: "d" },
      { detail: "language = 'dutch'", kind: "dictionary", name: "snow" },
    ]);
    const drops = [
      "DROP TEXT SEARCH CONFIGURATION c",
      "DROP TEXT SEARCH DICTIONARY snow",
      "DROP TEXT SEARCH DICTIONARY d",
      "DROP TEXT SEARCH TEMPLATE t",
      "DROP TEXT SEARCH PARSER p",
    ];
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change), source(3, ...drops)],
        await replayedModel(""),
        verify,
      ),
    );
    assert.deepEqual(await rows(), []);
  }),
);

native(
  "extract writes text search objects after their dependencies and applies on an empty database",
  () =>
    server.withDatabase(async (client) => {
      await client.query(
        `${all.join(";\n")}; CREATE TABLE docs (txt text, v tsvector GENERATED ALWAYS AS (to_tsvector('c', txt)) STORED)`,
      );
      const url = (await server.cluster()).url(client.database!);
      const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
      assert.deepEqual(result.omitted, []);
      const written = result.parts.map((part) => part.sql).join("\n");
      const at = (text: string) => written.indexOf(text);
      assert.ok(at("TEXT SEARCH PARSER") < at("TEXT SEARCH CONFIGURATION"));
      assert.ok(at("TEXT SEARCH TEMPLATE") < at("TEXT SEARCH DICTIONARY public.d"));
      assert.ok(at("TEXT SEARCH CONFIGURATION") < at("CREATE TABLE"));
      await server.withDatabase(async (empty) => {
        await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
        const { rows } = await empty.query(
          `SELECT (SELECT count(*)::int FROM pg_ts_config WHERE oid >= 16384) AS configurations,
           (SELECT count(*)::int FROM pg_ts_dict WHERE oid >= 16384) AS dictionaries`,
        );
        assert.deepEqual(rows, [{ configurations: 1, dictionaries: 2 }]);
      });
    }),
);
