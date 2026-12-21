// Several `ALTER TABLE` actions (ADR 0056 Decision 7): the pass order and the all-or-none outcome
// compared with PostgreSQL's. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect } from "effect";

import { document } from "@uncutsql/codec";
import type { SchemaDiffError } from "@uncutsql/core";

import { dialect, fromDatabaseSchema, schema } from "../../src/index.ts";
import { trivia } from "../../src/tokens.ts";
import { catalogSnapshot } from "./catalog.ts";
import { values } from "./expand-contract.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

const base = "CREATE TABLE t (a integer, b integer);";

const documentCodec = document(schema, trivia);

/** The SQL that the model of `sql` writes back. */
const throughModel = (sql: string): Promise<string> =>
  Effect.runPromise(
    Effect.flatMap(
      Effect.flatMap(dialect.parse(sql), (ast) => dialect.toDatabaseSchema(ast, "after")),
      (model) =>
        Effect.flatMap(fromDatabaseSchema(JSON.parse(JSON.stringify(model))), documentCodec.encode),
    ),
  );

const replay = (sql: string) =>
  Effect.flatMap(dialect.parse(`${base}\n${sql}`), (ast) => dialect.toDatabaseSchema(ast, "after"));

const columnsOf = async (client: Parameters<typeof values>[0]) =>
  (
    await values(
      client,
      "SELECT attname || ' ' || format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = 't'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
    )
  ).map((row) => String(row[0]));

const modelColumns = async (sql: string) =>
  (await Effect.runPromise(replay(sql))).tables
    .find((table) => table.identity.name === "t")!
    .columns.map((column) => column.name);

const refusedCodes = async (sql: string) =>
  ((await Effect.runPromise(Effect.flip(replay(sql)))) as SchemaDiffError).diagnostics.map(
    (item) => item.code,
  );

export const alterTableActionsTests = (native: Native, server: NativeServer): void => {
  native("ADD COLUMN c, DROP COLUMN c is refused: the drop runs first", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      await assert.rejects(client.query("ALTER TABLE t ADD COLUMN c integer, DROP COLUMN c"), {
        code: "42703",
      });
      assert.deepEqual(await columnsOf(client), ["a integer", "b integer"]);
      assert.deepEqual(await refusedCodes("ALTER TABLE t ADD COLUMN c integer, DROP COLUMN c;"), [
        "UndeclaredColumn",
      ]);
    }),
  );

  native("DROP COLUMN b, ADD COLUMN b text is accepted, written in either order", () =>
    server.withDatabase(async (client) => {
      for (const sql of [
        "ALTER TABLE t DROP COLUMN b, ADD COLUMN b text",
        "ALTER TABLE t ADD COLUMN c text, DROP COLUMN a, ALTER b SET DEFAULT 1",
      ]) {
        await client.query(base);
        await client.query(sql);
        assert.deepEqual(
          (await columnsOf(client)).map((column) => column.split(" ")[0]),
          await modelColumns(`${sql};`),
          sql,
        );
        await client.query("DROP TABLE t");
      }
    }),
  );

  native("a type change and a CHECK on the new type apply together", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const sql =
        "ALTER TABLE t ADD CONSTRAINT nonblank CHECK (a <> ''), ALTER a TYPE text USING a::text";
      await client.query(sql);
      assert.deepEqual(await columnsOf(client), ["a text", "b integer"]);
      assert.deepEqual(await modelColumns(`${sql};`), ["a", "b"]);
    }),
  );

  native("a failing second action leaves the table unchanged", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      for (const sql of [
        "ALTER TABLE t ADD COLUMN c integer, DROP COLUMN zz",
        "ALTER TABLE t DROP COLUMN b, ADD COLUMN a text",
        "ALTER TABLE t ALTER b SET DEFAULT 1, DROP COLUMN b",
      ]) {
        await assert.rejects(client.query(sql));
        assert.deepEqual(await columnsOf(client), ["a integer", "b integer"], sql);
        const codes = await refusedCodes(`${sql}; ALTER TABLE t ADD COLUMN c integer;`);
        assert.equal(codes.length, 1, sql);
      }
    }),
  );

  native("IF EXISTS skips of DROP EXPRESSION, DROP IDENTITY, columns and constraints", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      for (const sql of [
        "ALTER TABLE t ALTER b DROP EXPRESSION IF EXISTS",
        "ALTER TABLE t ALTER COLUMN b DROP IDENTITY IF EXISTS",
        "ALTER TABLE t DROP COLUMN IF EXISTS zz RESTRICT, DROP CONSTRAINT IF EXISTS zz RESTRICT",
      ]) {
        await client.query(sql);
        assert.deepEqual(await columnsOf(client), ["a integer", "b integer"], sql);
        assert.deepEqual(await modelColumns(`${sql};`), ["a", "b"], sql);
      }
      // A missing column still refuses, IF EXISTS or not.
      await assert.rejects(client.query("ALTER TABLE t ALTER zz DROP IDENTITY IF EXISTS"), {
        code: "42703",
      });
      assert.deepEqual(await refusedCodes("ALTER TABLE t ALTER zz DROP IDENTITY IF EXISTS;"), [
        "UndeclaredColumn",
      ]);
    }),
  );

  native("ADD COLUMN IF NOT EXISTS over an equal column has no effect", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      const sql = "ALTER TABLE t ADD COLUMN IF NOT EXISTS b integer";
      await client.query(sql);
      assert.deepEqual(await columnsOf(client), ["a integer", "b integer"]);
      assert.deepEqual(await modelColumns(`${sql};`), ["a", "b"]);
      // PostgreSQL skips a different column with a notice; the model refuses the statement.
      const different = "ALTER TABLE t ADD COLUMN IF NOT EXISTS b text";
      await client.query(different);
      assert.deepEqual(await columnsOf(client), ["a integer", "b integer"]);
      assert.deepEqual(await refusedCodes(`${different};`), ["IgnoredIfNotExists"]);
    }),
  );

  native("a rename is never in a list, and IF EXISTS skips a missing table", () =>
    server.withDatabase(async (client) => {
      await client.query(base);
      for (const sql of [
        "ALTER TABLE t RENAME a TO c, DROP b",
        "ALTER TABLE t DROP b, RENAME a TO c",
        "ALTER TABLE t DROP b,",
      ]) {
        await assert.rejects(client.query(sql), { code: "42601" }, sql);
      }
      await client.query("ALTER TABLE IF EXISTS missing ADD COLUMN c integer, DROP COLUMN b");
      await client.query("ALTER TABLE IF EXISTS ONLY (t) * RENAME a TO c").catch(() => undefined);
      await client.query("ALTER TABLE IF EXISTS t * RENAME a TO c");
      assert.deepEqual(await modelColumns("ALTER TABLE IF EXISTS missing DROP COLUMN b;"), [
        "a",
        "b",
      ]);
      assert.deepEqual(await columnsOf(client), ["c integer", "b integer"]);
    }),
  );

  // Table properties (ADR 0056 Decisions 2 and 3, PGT-03-4).
  const heapAm = "CREATE ACCESS METHOD x TYPE TABLE HANDLER heap_tableam_handler;";
  const tableRow = async (client: Parameters<typeof values>[0]) =>
    (await catalogSnapshot(client)).tables.find((item) => (item as { name: string }).name === "t");
  const rowOf = (expected: object) => ({
    accessMethod: "heap",
    clusterOn: null,
    forceRowSecurity: null,
    name: "t",
    owner: null,
    parameters: [],
    persistence: "p",
    replicaIdentity: null,
    rowSecurity: null,
    schema: "public",
    tablespace: null,
    ...expected,
  });

  const changes: readonly (readonly [
    sql: string,
    setup: string,
    row: { accessMethod?: string; parameters?: string[]; persistence?: string },
  ])[] = [
    ["ALTER TABLE t SET UNLOGGED", "", { persistence: "u" }],
    ["ALTER TABLE t SET LOGGED", "", {}],
    ["ALTER TABLE t SET LOGGED", "ALTER TABLE t SET UNLOGGED;", {}],
    ["ALTER TABLE t SET UNLOGGED", "ALTER TABLE t SET UNLOGGED;", { persistence: "u" }],
    ["ALTER TABLE t SET LOGGED, SET UNLOGGED", "", { persistence: "u" }],
    ["ALTER TABLE t SET UNLOGGED, SET LOGGED", "ALTER TABLE t SET UNLOGGED;", {}],
    ["ALTER TABLE t SET ACCESS METHOD heap", "", {}],
    ["ALTER TABLE t SET ACCESS METHOD DEFAULT", "", {}],
    ["ALTER TABLE t SET ACCESS METHOD heap, SET ACCESS METHOD heap", "", {}],
    ["ALTER TABLE t SET TABLESPACE pg_default", "", {}],
    ["ALTER TABLE t SET WITHOUT OIDS", "", {}],
    ["ALTER TABLE t SET (fillfactor = 70)", "", { parameters: ["fillfactor=70"] }],
    [
      "ALTER TABLE t SET (autovacuum_enabled, FILLFACTOR = '60', parallel_workers = 1.5)",
      "ALTER TABLE t SET (fillfactor = 70, vacuum_truncate);",
      {
        parameters: [
          "autovacuum_enabled=true",
          "fillfactor=60",
          "parallel_workers=1.5",
          "vacuum_truncate=true",
        ],
      },
    ],
    [
      "ALTER TABLE t RESET (fillfactor, nope, other.name)",
      "ALTER TABLE t SET (fillfactor = 70, vacuum_truncate = off);",
      { parameters: ["vacuum_truncate=off"] },
    ],
    [
      "ALTER TABLE t SET (fillfactor = 60), RESET (fillfactor)",
      "ALTER TABLE t SET (fillfactor = 70);",
      {},
    ],
    [
      "ALTER TABLE t RESET (fillfactor), SET (fillfactor = 60)",
      "ALTER TABLE t SET (fillfactor = 70);",
      { parameters: ["fillfactor=60"] },
    ],
    [
      "ALTER TABLE t SET UNLOGGED, ADD COLUMN c integer, SET (fillfactor = 80), DROP COLUMN b",
      "",
      { parameters: ["fillfactor=80"], persistence: "u" },
    ],
  ];
  for (const [sql, setup, expected] of changes) {
    native(`${sql}${setup === "" ? "" : ` after ${setup}`}: the catalog is the model's`, () =>
      server.withDatabase(async (client) => {
        await client.query(`${base}${setup}${sql}`);
        const direct = await catalogSnapshot(client);
        assert.deepEqual(
          direct.tables.find((item) => (item as { name: string }).name === "t"),
          rowOf(expected),
        );
        // The model written back as SQL builds the same catalog.
        const written = await throughModel(`${base}${setup}${sql};`);
        await server.withDatabase(async (other) => {
          await other.query(written);
          const mine = await catalogSnapshot(other);
          assert.deepEqual(
            mine.tables.find((item) => (item as { name: string }).name === "t"),
            rowOf(expected),
            written,
          );
        });
      }),
    );
  }

  native("SET ACCESS METHOD and SET TABLESPACE record the name, as the catalog does", () =>
    server.withDatabase(async (client) => {
      await client.query(`${heapAm}${base}ALTER TABLE t SET ACCESS METHOD x`);
      assert.equal(((await tableRow(client)) as { accessMethod: string }).accessMethod, "x");
      const model = await Effect.runPromise(
        Effect.flatMap(dialect.parse(`${heapAm}${base}ALTER TABLE t SET ACCESS METHOD x`), (ast) =>
          dialect.toDatabaseSchema(ast, "after"),
        ),
      );
      assert.deepEqual(model.tables[0]!.options, { "postgresql:accessMethod": "x" });
      await client.query("ALTER TABLE t SET ACCESS METHOD DEFAULT");
      assert.equal(((await tableRow(client)) as { accessMethod: string }).accessMethod, "heap");
    }),
  );

  const refusals: readonly (readonly [setup: string, sql: string])[] = [
    ["", "ALTER TABLE t SET (nope = 1)"],
    ["", "ALTER TABLE t SET (oids = false)"],
    ["", "ALTER TABLE t SET (foo.x = 1)"],
    ["", "ALTER TABLE t SET (fillfactor = 5)"],
    ["", "ALTER TABLE t SET (fillfactor)"],
    ["", "ALTER TABLE t SET (fillfactor = 50, fillfactor = 60)"],
    ["", "ALTER TABLE t SET (autovacuum_enabled = 'abc')"],
    ["", "ALTER TABLE t RESET (fillfactor = 1)"],
    ["", "ALTER TABLE t RESET (nope = 1)"],
    ["", "ALTER TABLE t SET TABLESPACE pg_default, SET TABLESPACE pg_default"],
    ["", "ALTER TABLE t SET ACCESS METHOD x, SET ACCESS METHOD heap"],
    ["", "ALTER TABLE t SET ACCESS METHOD x, SET ACCESS METHOD DEFAULT"],
    ["", "ALTER TABLE t SET UNLOGGED, SET UNLOGGED"],
    ["", "ALTER TABLE t SET UNLOGGED, SET LOGGED"],
    ["ALTER TABLE t SET UNLOGGED;", "ALTER TABLE t SET LOGGED, SET LOGGED"],
    ["ALTER TABLE t SET UNLOGGED;", "ALTER TABLE t SET LOGGED, SET UNLOGGED"],
    [
      "CREATE UNLOGGED TABLE u (a integer PRIMARY KEY); CREATE UNLOGGED TABLE r (a integer REFERENCES u);",
      "ALTER TABLE r SET LOGGED",
    ],
    [
      "CREATE TABLE u (a integer PRIMARY KEY); CREATE TABLE r (a integer REFERENCES u);",
      "ALTER TABLE u SET UNLOGGED",
    ],
  ];
  for (const [setup, sql] of refusals) {
    native(
      `${sql}${setup === "" ? "" : ` after ${setup}`}: refused with PostgreSQL's message`,
      () =>
        server.withDatabase(async (client) => {
          await client.query(`${heapAm}${base}${setup}`);
          const refusal = (await client.query(sql).then(
            () => assert.fail(`${sql} was accepted`),
            (error: unknown) => error,
          )) as { code: string; message: string };
          const error = (await Effect.runPromise(
            Effect.flip(replay(`${setup}\n${sql}`)),
          )) as SchemaDiffError;
          assert.deepEqual(
            error.diagnostics.map((item) => [
              item.code,
              item.message.slice(item.message.indexOf(": ") + 2),
            ]),
            [["IncompatibleChange", refusal.message]],
            sql,
          );
          // The table is unchanged.
          assert.deepEqual(await tableRow(client), rowOf(await persistenceOf(setup)));
        }),
    );
  }

  const persistenceOf = async (setup: string) =>
    setup.includes("t SET UNLOGGED") ? { persistence: "u" } : {};

  native("a self-reference does not stop SET UNLOGGED or SET LOGGED", () =>
    server.withDatabase(async (client) => {
      await client.query("CREATE TABLE t (a integer PRIMARY KEY, b integer REFERENCES t)");
      await client.query("ALTER TABLE t SET UNLOGGED");
      await client.query("ALTER TABLE t SET LOGGED");
      const sql = "CREATE TABLE t (a integer PRIMARY KEY, b integer REFERENCES t);";
      for (const action of ["SET UNLOGGED", "SET LOGGED"]) {
        await Effect.runPromise(
          Effect.flatMap(dialect.parse(`${sql}\nALTER TABLE t ${action}`), (ast) =>
            dialect.toDatabaseSchema(ast, "after"),
          ),
        );
      }
    }),
  );

  native(
    "the lock of SET (…) and RESET (…) is ACCESS EXCLUSIVE exactly when the cost says so",
    () =>
      server.withDatabase(async (client) => {
        const parameters = [
          "autovacuum_enabled = false",
          "autovacuum_analyze_scale_factor = 0.5",
          "autovacuum_vacuum_cost_limit = 100",
          "fillfactor = 70",
          "log_autovacuum_min_duration = 10",
          "parallel_workers = 2",
          "toast_tuple_target = 200",
          "user_catalog_table = true",
          "vacuum_index_cleanup = off",
          "vacuum_truncate = false",
          "toast.autovacuum_enabled = false",
        ];
        await client.query("CREATE TABLE t (a integer, b text)");
        for (const sql of [
          ...parameters.map((item) => `ALTER TABLE t SET (${item})`),
          ...parameters.map((item) => `ALTER TABLE t RESET (${item.split(" = ")[0]})`),
          "ALTER TABLE t SET LOGGED",
          "ALTER TABLE t SET UNLOGGED",
          "ALTER TABLE t SET WITHOUT OIDS",
          "ALTER TABLE t SET TABLESPACE pg_default",
          "ALTER TABLE t SET ACCESS METHOD heap",
        ]) {
          await client.query("BEGIN");
          await client.query(sql);
          const held = (
            await values(
              client,
              "SELECT mode FROM pg_locks WHERE relation = 't'::regclass AND mode <> 'AccessShareLock'",
            )
          ).map((row) => String(row[0]));
          await client.query("ROLLBACK");
          const flows = await Effect.runPromise(
            Effect.flatMap(dialect.parse(`${base}\n${sql}`), (ast) => dialect.toDataFlow!(ast)),
          );
          const exclusive = (flows[1]?.costs ?? []).some(
            (item) => item._tag === "Lock" && item.mode === "ACCESS EXCLUSIVE",
          );
          assert.equal(held.includes("AccessExclusiveLock"), exclusive, sql);
        }
      }),
  );
};
