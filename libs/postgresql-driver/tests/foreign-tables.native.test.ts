// Foreign tables in the driver (ADR 0073 Decisions 2.1 and 9, PGC-07-4): `inspectDatabase` reads
// relkind `f` as tables with `postgresql:server`, `postgresql:options` and the column `OPTIONS`, as
// replay records them; the fingerprint covers them; a migration creates, alters and drops them in
// its transaction (`CREATE`, `ALTER` and `DROP FOREIGN TABLE` are allowed, `IMPORT FOREIGN SCHEMA`
// is not); `extract` writes them back after their server. The environment variables of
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

const servers = [
  "CREATE FOREIGN DATA WRAPPER w",
  "CREATE SERVER s FOREIGN DATA WRAPPER w",
  "CREATE SERVER s2 FOREIGN DATA WRAPPER w",
];
const all = [
  ...servers,
  "CREATE TABLE p (a integer) PARTITION BY RANGE (a)",
  `CREATE FOREIGN TABLE ft (
    id integer OPTIONS (column_name 'remote_id', z '1') NOT NULL,
    note text OPTIONS (column_name 'n') COLLATE "C",
    CONSTRAINT ft_id CHECK (id > 0)
  ) SERVER s OPTIONS (schema_name 'r', table_name 'items')`,
  "CREATE FOREIGN TABLE fp PARTITION OF p FOR VALUES FROM (0) TO (10) SERVER s2",
  "CREATE FOREIGN TABLE base (x integer OPTIONS (column_name 'bx')) SERVER s",
  "CREATE FOREIGN TABLE child (extra integer) INHERITS (base) SERVER s",
];

native("inspect reads foreign tables like replay", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const read = await inspectedModel(client);
    const replayed = await Effect.runPromise(
      canonicalDatabaseSchema(await replayedModel(all.join(";\n"))),
    );
    const foreign = read.tables.filter(
      (table) => table.options?.["postgresql:server"] !== undefined,
    );
    assert.deepEqual(
      foreign.map((table) => [table.name, table.options?.["postgresql:server"]]),
      [
        ["base", { name: "s" }],
        ["child", { name: "s" }],
        ["fp", { name: "s2" }],
        ["ft", { name: "s" }],
      ],
    );
    assert.deepEqual(
      foreign.find((table) => table.name === "ft")?.options?.["postgresql:options"],
      [
        { name: "schema_name", value: "r" },
        { name: "table_name", value: "items" },
      ],
    );
    const note = foreign
      .find((table) => table.name === "ft")
      ?.columns.find((column) => column.name === "note");
    assert.deepEqual(note?.constraints.find((item) => item.kind === "FdwOptions")?.properties, {
      options: [{ name: "column_name", value: "n" }],
    });
    const diff = await Effect.runPromise(diffStructures(dialect, read, replayed));
    assert.deepEqual(diff.changes, []);
  }),
);

const fingerprintOf = async (client: pg.Client) => {
  await client.query("BEGIN; SET LOCAL search_path = public");
  const scope = await Effect.runPromise(listUserNamespaces(client));
  const fingerprint = await Effect.runPromise(catalogFingerprint(client, scope));
  await client.query("COMMIT");
  return fingerprint;
};

native("the fingerprint covers the server, the options and the column options", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const first = await fingerprintOf(client);
    assert.deepEqual(
      first.foreignTables.map((row) => [row["kind"], row["name"], row["sub"], row["detail"]]),
      [
        ["column", "base", "x", "options=column_name=bx"],
        ["column", "ft", "id", "options=column_name=remote_id,z=1"],
        ["column", "ft", "note", "options=column_name=n"],
        ["table", "base", "", "server=s"],
        ["table", "child", "", "server=s"],
        ["table", "fp", "", "server=s2"],
        ["table", "ft", "", "server=s options=schema_name=r,table_name=items"],
      ],
    );
    await client.query("ALTER FOREIGN TABLE ft OPTIONS (SET table_name 'other')");
    await client.query("ALTER FOREIGN TABLE ft ALTER COLUMN note OPTIONS (SET column_name 'm')");
    const second = (await fingerprintOf(client)).foreignTables;
    const changed = second.filter(
      (row) => !first.foreignTables.some((old) => JSON.stringify(old) === JSON.stringify(row)),
    );
    assert.deepEqual(
      changed.map((row) => [row["name"], row["sub"]]),
      [
        ["ft", "note"],
        ["ft", ""],
      ],
    );
  }),
);

native("apply creates, alters and drops foreign tables and compares the catalog rows", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    const rows = async () =>
      (
        await client.query(
          `SELECT c.relname AS name, s.srvname AS server, coalesce(ft.ftoptions::text, '') AS options,
             (SELECT coalesce(string_agg(a.attname || ':' || a.attfdwoptions::text, ';' ORDER BY a.attnum), '')
               FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attfdwoptions IS NOT NULL) AS columns
           FROM pg_foreign_table ft JOIN pg_class c ON c.oid = ft.ftrelid
           JOIN pg_foreign_server s ON s.oid = ft.ftserver ORDER BY 1`,
        )
      ).rows;
    const first = [
      ...servers,
      "CREATE FOREIGN TABLE ft (id integer OPTIONS (column_name 'a')) SERVER s OPTIONS (table_name 't')",
      "CREATE FOREIGN TABLE gone (a integer) SERVER s2",
    ];
    await Effect.runPromise(
      applyMigrations(url, [source(1, ...first)], await replayedModel(first.join(";\n")), verify),
    );
    assert.deepEqual(
      await rows(),
      [
        { columns: "", name: "gone", options: "", server: "s2" },
        { columns: "id:{column_name=a}", name: "ft", options: "{table_name=t}", server: "s" },
      ].toSorted((left, right) => left.name.localeCompare(right.name)),
    );
    const change = [
      "ALTER FOREIGN TABLE ft OPTIONS (SET table_name 'u', ADD extra 'x')",
      "ALTER FOREIGN TABLE ft ALTER COLUMN id OPTIONS (SET column_name 'b')",
      "ALTER FOREIGN TABLE ft ADD COLUMN note text OPTIONS (column_name 'n')",
      "DROP FOREIGN TABLE gone",
    ];
    const second = [
      ...servers,
      `CREATE FOREIGN TABLE ft (id integer OPTIONS (column_name 'b'), note text OPTIONS (column_name 'n'))
         SERVER s OPTIONS (table_name 'u', extra 'x')`,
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
      {
        columns: "id:{column_name=b};note:{column_name=n}",
        name: "ft",
        options: "{table_name=u,extra=x}",
        server: "s",
      },
    ]);
    await Effect.runPromise(
      applyMigrations(
        url,
        [source(1, ...first), source(2, ...change), source(3, "DROP FOREIGN TABLE ft")],
        await replayedModel(servers.join(";\n")),
        verify,
      ),
    );
    assert.deepEqual(await rows(), []);
  }),
);

native("IMPORT FOREIGN SCHEMA is not allowed in a migration", () =>
  server.withDatabase(async (client) => {
    const url = (await server.cluster()).url(client.database!);
    await assert.rejects(
      Effect.runPromise(
        applyMigrations(
          url,
          [source(1, ...servers, "IMPORT FOREIGN SCHEMA remote FROM SERVER s INTO public")],
          await replayedModel(servers.join(";\n")),
          verify,
        ),
      ),
      /not allowed in a migration/,
    );
  }),
);

native("extract writes foreign tables after their server and applies on an empty database", () =>
  server.withDatabase(async (client) => {
    await client.query(all.join(";\n"));
    const url = (await server.cluster()).url(client.database!);
    const result = await Effect.runPromise(extract(url, { managedSchemas: ["public"] }));
    assert.deepEqual(result.omitted, []);
    const written = result.parts.map((part) => part.sql).join("\n");
    const at = (text: string) => written.indexOf(text);
    assert.ok(at("CREATE SERVER s ") < at("CREATE FOREIGN TABLE"));
    await server.withDatabase(async (empty) => {
      await applyExtracted((await server.cluster()).url(empty.database!), result.parts);
      const { rows } = await empty.query(
        "SELECT (SELECT count(*)::int FROM pg_foreign_table) AS tables",
      );
      assert.deepEqual(rows, [{ tables: 4 }]);
    });
  }),
);
