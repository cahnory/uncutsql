// Native lowering oracle of ADR 0004 Decision 7, items 1 and 2, registered by `native.test.ts` so
// that one cluster serves the file. A missing golden `expected.sql` is written for review; set
// UNCUTSQL_UPDATE_GOLDEN=1 to rewrite existing ones after reviewing a change.
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";

import {
  diffStructures,
  mergeMigrationDecisions,
  planDatabaseMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type { TypeChangeLiteral } from "@uncutsql/core";

import { dialect } from "../../src/dialect.ts";
import {
  caseModel,
  caseResolutions,
  downMigration,
  modelOf,
  script,
  upMigration,
} from "../workflow.ts";
import { catalogSnapshot } from "./catalog.ts";
import type { CatalogSnapshot } from "./catalog.ts";
import type { NativeServer } from "./server.ts";

type Native = (name: string, body: (t: TestContext) => Promise<void>) => void;

const cases = new URL("../fixtures/migrations/", import.meta.url);

/**
 * Pair cases: every directory of `fixtures/migrations/` but `unsupported/`, then those of
 * `fixtures/migrations-driver-pending/`. The latter change what the driver does not read or run yet
 * (unlogged tables, table properties alone), which its fixture tests would read from `migrations/`.
 */
const pairCases = (): readonly string[] => [
  ...globSync("*/after.sql", { cwd: cases })
    .map((file) => file.slice(0, -"/after.sql".length))
    .filter((name) => name !== "unsupported")
    .toSorted(),
  ...globSync("*/after.sql", {
    cwd: new URL("../fixtures/migrations-driver-pending/", import.meta.url),
  })
    .map((file) => `../migrations-driver-pending/${file.slice(0, -"/after.sql".length)}`)
    .toSorted(),
];

const optional = (url: URL): string | undefined =>
  existsSync(url) ? readFileSync(url, "utf8") : undefined;

type Client = Parameters<Parameters<NativeServer["withDatabase"]>[0]>[0];

/** Runs a script; an empty script runs nothing. */
const execute = async (client: Client, sql: string) => {
  if (sql.trim() !== "") {
    await client.query(sql);
  }
};

/**
 * Runs a migration script with the driver's `SET LOCAL check_function_bodies = off` (ADR 0023
 * Decision 6): phase 8c creates `sql` functions before phase 10 creates the tables they read.
 */
const migrate = (client: Client, sql: string) =>
  execute(client, sql.replace(/^BEGIN;$/m, "BEGIN;\nSET LOCAL check_function_bodies = off;"));

export const migrationTests = (
  native: Native,
  server: NativeServer,
  corpus: readonly {
    readonly file: string;
    /** The setup, then the document without its `DECLARE` statements. */
    readonly runnable: string;
    /** The unmanaged side of the document (ADR 0024), or empty. */
    readonly setup: string;
    readonly text: string;
  }[],
  hasVector: (client: Client) => Promise<boolean>,
): void => {
  const emptyModel = modelOf("");
  /** The catalog after `sql`, then the migration script `migration`. */
  const snapshotOf = (sql: string, migration = ""): Promise<CatalogSnapshot> =>
    server.withDatabase(async (client) => {
      await execute(client, sql);
      await migrate(client, migration);
      return catalogSnapshot(client);
    });

  const guardedRetype = (
    beforeSql: string,
    afterSql: string,
    loss: "guard" | "accept_loss" = "guard",
    fallback?: TypeChangeLiteral,
    rename?: string,
  ) =>
    Effect.gen(function* () {
      const before = modelOf(beforeSql);
      const after = modelOf(afterSql);
      const fresh = yield* prepareMigrationDecisions(before, after, dialect.typeChange);
      const review =
        rename === undefined
          ? fresh
          : yield* mergeMigrationDecisions(
              fresh,
              {
                ...fresh,
                decisions: fresh.decisions.map((item) =>
                  "enum" in item
                    ? { ...item, resolution: { action: "rename", target: rename } }
                    : item,
                ),
              },
              dialect.typeChange,
            );
      const { diff } = yield* resolveMigrationDecisions(
        before,
        after,
        {
          ...review,
          decisions: review.decisions.map((item) => ({
            ...item,
            resolution:
              "kind" in item && item.kind === "type_change_loss"
                ? { action: loss }
                : "kind" in item && item.kind === "type_change_failure"
                  ? fallback === undefined
                    ? { action: "accept_failure" as const }
                    : { fallback: { literal: fallback } }
                  : item.resolution,
          })),
        },
        dialect.typeChange,
      );
      const sql = yield* script(planDatabaseMigration(diff), before, after);
      const replayed = modelOf(`${beforeSql};\n${sql}`);
      assert.deepEqual((yield* diffStructures(dialect, after, replayed)).changes, []);
      return sql;
    });

  const expectGuard = async (client: Client, sql: string, reason: string) => {
    await assert.rejects(migrate(client, sql), { code: "23514", detail: new RegExp(reason) });
    await client.query("ROLLBACK");
  };

  native("array_send places a one-element array's send payload at byte offset 24", () =>
    server.withDatabase(async (client) => {
      const { rows } = await client.query<{ matches: boolean }>(
        `SELECT substr(array_send(ARRAY[v]), 25) = int4send(v) AS matches
         FROM (VALUES (123456789), (-123456789)) AS sample(v)`,
      );
      assert.deepEqual(rows, [{ matches: true }, { matches: true }]);
    }),
  );

  for (const [type, source, replacement] of [
    ["vector", "'[1,2]'", "[1,2,3]"],
    ["halfvec", "'[1,2]'", "[1,2,3]"],
    ["sparsevec", "'{2:1}/2'", "{2:1}/3"],
    ["vector[]", "ARRAY[NULL, '[1,2]'::vector(2), '[1,2]'::vector(2)]", undefined],
    ["sparsevec[]", "ARRAY[NULL, '{2:1}/2'::sparsevec(2), '{2:1}/2'::sparsevec(2)]", undefined],
  ] as const) {
    for (const fallback of replacement === undefined ? [false] : [false, true]) {
      native(
        `pgvector modifier change for ${type} with ${fallback ? "fallback" : "accept_failure"}`,
        (t) =>
          server.withDatabase(async (client) => {
            if (!(await hasVector(client))) {
              t.skip("extension vector is not available on this server");
              return;
            }
            const table = (dimension: number) =>
              `CREATE EXTENSION vector; CREATE TABLE items (id integer PRIMARY KEY, v ${type.replace(/^\w+/, (base) => `${base}(${dimension})`)});`;
            const before = table(2);
            const after = table(3);
            const sql = await Effect.runPromise(
              guardedRetype(before, after, "guard", fallback ? replacement : undefined),
            );
            await execute(client, `${before} INSERT INTO items VALUES (1, ${source}), (2, NULL)`);
            if (!fallback) {
              await expectGuard(client, sql, "type_change_failure: public\\.items\\.v count=1");
              await execute(client, "DELETE FROM items WHERE id = 1");
            }
            await migrate(client, sql);
            assert.deepEqual(
              (await client.query("SELECT v::text FROM items ORDER BY id")).rows.map(({ v }) => v),
              fallback ? [replacement, null] : [null],
            );
            assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
          }),
      );
    }
  }

  for (const [source, target, values, loss, fallback, reason, expected] of [
    [
      "double precision",
      "real",
      "(4e38), (1e-46), (0.1), ('-0'), ('NaN')",
      "guard",
      undefined,
      ["failure", 2],
      ["4e+38", "1e-46", "0.1", "-0", "NaN"],
    ],
    [
      "double precision",
      "real",
      "(4e38), (1e-46), (0.1), ('-0'), ('Infinity')",
      "guard",
      1.25,
      ["loss", 1],
      ["4e+38", "1e-46", "0.1", "-0", "Infinity"],
    ],
    [
      "double precision",
      "real",
      "(3.4028235677973366e38), (7.006492321624085e-46), (3.4028235677973362e38), (7.006492321624087e-46), (0.1), ('-0'), ('-Infinity'), ('NaN'), (NULL)",
      "accept_loss",
      1.25,
      undefined,
      ["1.25", "1.25", "3.4028235e+38", "1e-45", "0.1", "-0", "-Infinity", "NaN", null],
    ],
    [
      "double precision[][]",
      "real[][]",
      "('{{-7.006492321624085e-46,1},{0,NULL}}'), ('{{-3.4028235677973366e38,0},{NaN,NULL}}'), ('[0:0][4:7]={{-7.006492321624087e-46,-3.4028235677973362e38,Infinity,-0}}'), ('{}'), (NULL)",
      "accept_loss",
      [[1.25]],
      undefined,
      ["{{1.25}}", "{{1.25}}", "[0:0][4:7]={{-1e-45,-3.4028235e+38,Infinity,-0}}", "{}", null],
    ],
    [
      "double precision",
      "bigint",
      "(-9223372036854775808), (9223372036854775808), (-9223372036854777856), (9223372036854774784), (NULL)",
      "guard",
      undefined,
      ["failure", 2],
      [
        "-9.223372036854776e+18",
        "9.223372036854776e+18",
        "-9.223372036854778e+18",
        "9.223372036854775e+18",
        null,
      ],
    ],
    [
      "double precision",
      "bigint",
      "(-9223372036854775808), (9223372036854775808), (-9223372036854777856), (9223372036854774784), (2.5), ('-0'), (NULL)",
      "accept_loss",
      7,
      undefined,
      ["-9223372036854775808", "7", "7", "9223372036854774784", "2", "0", null],
    ],
    [
      "real",
      "bigint",
      "('-0'), (0), (2), ('NaN')",
      "guard",
      7,
      ["loss", 1],
      ["-0", "0", "2", "NaN"],
    ],
    [
      "bigint",
      "double precision",
      "(9007199254740992), (9007199254740993), (-9223372036854775808), (9223372036854775807)",
      "guard",
      undefined,
      ["loss", 2],
      ["9007199254740992", "9007199254740993", "-9223372036854775808", "9223372036854775807"],
    ],
    [
      "numeric(10,2)",
      "numeric(5,1)",
      "(9999.95), (9999.94), (0.10), ('NaN'), (NULL)",
      "guard",
      7.5,
      ["loss", 1],
      ["9999.95", "9999.94", "0.10", "NaN", null],
    ],
    [
      "numeric(10,2)",
      "numeric(5,1)",
      "(9999.95), (9999.94), (0.10), ('NaN'), (NULL)",
      "guard",
      undefined,
      ["failure", 1],
      ["9999.95", "9999.94", "0.10", "NaN", null],
    ],
    [
      "numeric(10,2)",
      "numeric(5,1)",
      "(9999.95), (9999.94), (0.10), ('NaN'), (NULL)",
      "accept_loss",
      7.5,
      undefined,
      ["7.5", "9999.9", "0.1", "NaN", null],
    ],
    [
      "double precision[]",
      "numeric(2,1)[]",
      "('{9.95,-0}'), ('{Infinity,NaN}'), ('[0:2]={9.94,NaN,NULL}'), (NULL)",
      "accept_loss",
      [1.5],
      undefined,
      ["{1.5}", "{1.5}", "[0:2]={9.9,NaN,NULL}", null],
    ],
    [
      "double precision",
      "numeric",
      "('5e-324'), (0.5), ('-0'), ('NaN'), ('Infinity'), ('-Infinity')",
      "guard",
      undefined,
      ["loss", 2],
      ["5e-324", "0.5", "-0", "NaN", "Infinity", "-Infinity"],
    ],
    [
      "numeric",
      "real",
      "(1e39), (0.5), ('-Infinity'), ('NaN')",
      "guard",
      undefined,
      ["failure", 1],
      [`1${"0".repeat(39)}`, "0.5", "-Infinity", "NaN"],
    ],
    [
      "numeric",
      "real",
      "(0.1), (0.5), ('Infinity'), ('NaN')",
      "guard",
      undefined,
      ["loss", 1],
      ["0.1", "0.5", "Infinity", "NaN"],
    ],
    [
      "numeric",
      "real",
      "(1e-46), (1e39), (0.1), (0.5), ('Infinity'), ('-Infinity'), ('NaN'), (NULL)",
      "accept_loss",
      1.25,
      undefined,
      ["1.25", "1.25", "0.1", "0.5", "Infinity", "-Infinity", "NaN", null],
    ],
    [
      "numeric",
      "integer",
      "(1.5), (2), (NULL)",
      "guard",
      undefined,
      ["loss", 1],
      ["1.5", "2", null],
    ],
    [
      "numeric",
      "integer",
      "(1.5), (-1.5), (NULL)",
      "accept_loss",
      undefined,
      undefined,
      ["2", "-2", null],
    ],
    [
      "numeric",
      "integer",
      "('NaN'), (2147483647.5), (-2147483648.5), (1.5), (NULL)",
      "guard",
      undefined,
      ["failure", 3],
      ["NaN", "2147483647.5", "-2147483648.5", "1.5", null],
    ],
    [
      "numeric",
      "integer",
      "('NaN'), (2147483647.5), (-2147483648.4), (1.5), (NULL)",
      "accept_loss",
      7,
      undefined,
      ["7", "7", "-2147483648", "2", null],
    ],
    [
      "numeric(4,0)",
      "smallint",
      "('NaN'), (9999)",
      "guard",
      undefined,
      ["failure", 1],
      ["NaN", "9999"],
    ],
    [
      "bigint",
      "integer",
      "(-2147483649), (2147483648), (2147483647)",
      "guard",
      undefined,
      ["failure", 2],
      ["-2147483649", "2147483648", "2147483647"],
    ],
    [
      "bigint[]",
      "integer[]",
      "('{2147483648,2147483649}'), ('[0:1]={1,NULL}'), ('{}'), (NULL)",
      "guard",
      undefined,
      ["failure", 1],
      ["{2147483648,2147483649}", "[0:1]={1,NULL}", "{}", null],
    ],
    [
      "bigint[]",
      "integer[]",
      "('{2147483648,2147483649}'), ('[0:1]={1,NULL}'), ('{}'), (NULL)",
      "guard",
      [7, null],
      undefined,
      ["{7,NULL}", "[0:1]={1,NULL}", "{}", null],
    ],
    [
      "numeric[]",
      "integer[]",
      "('{1.5,1.4,NaN}'), ('{NaN,2147483648}'), (NULL)",
      "guard",
      [7],
      undefined,
      // The fallback replaces both arrays whole, so no element is rounded.
      ["{7}", "{7}", null],
    ],
    [
      "numeric[]",
      "integer[]",
      "('{1.5,1.4,NaN}'), ('{1.5,2}'), (NULL)",
      "guard",
      [7],
      ["loss", 1],
      ["{1.5,1.4,NaN}", "{1.5,2}", null],
    ],
    [
      "numeric[]",
      "integer[]",
      "('{1.5,1.4,NaN}'), ('[0:1]={1.5,NULL}'), (NULL)",
      "accept_loss",
      [7],
      undefined,
      ["{7}", "[0:1]={2,NULL}", null],
    ],
    [
      "numeric[][]",
      "integer[][]",
      "('{{1.5,NaN},{NULL,3}}'), ('[-1:0][4:5]={{1.5,NULL},{1,2}}')",
      "accept_loss",
      [
        [7, null],
        [8, 9],
      ],
      undefined,
      ["{{7,NULL},{8,9}}", "[-1:0][4:5]={{2,NULL},{1,2}}"],
    ],
    [
      "bigint",
      "numeric(3,2)",
      "(10), (-10), (9), (NULL)",
      "guard",
      1.25,
      undefined,
      ["1.25", "1.25", "9.00", null],
    ],
  ] as const) {
    const outcome = reason ? `${reason[0]} guard` : fallback === undefined ? loss : "fallback";
    native(`numeric type change ${source} to ${target}, ${outcome}`, () =>
      server.withDatabase(async (client) => {
        const table = (type: string) =>
          `CREATE TABLE numeric_retype (id integer GENERATED ALWAYS AS IDENTITY, v ${type})`;
        const before = table(source);
        const after = table(target);
        const sql = await Effect.runPromise(guardedRetype(before, after, loss, fallback));
        await execute(client, `${before}; INSERT INTO numeric_retype (v) VALUES ${values}`);
        if (reason) {
          const [kind, count] = reason;
          await expectGuard(
            client,
            sql,
            `type_change_${kind}: public\\.numeric_retype\\.v count=${count}`,
          );
        } else {
          await migrate(client, sql);
        }
        assert.deepEqual(
          (await client.query("SELECT v::text FROM numeric_retype ORDER BY id")).rows.map(
            ({ v }) => v,
          ),
          expected,
        );
        assert.deepEqual(await catalogSnapshot(client), await snapshotOf(reason ? before : after));
      }),
    );
  }

  for (const [source, target, values, loss, fallback, reason, expected] of [
    [
      "timestamptz",
      "timestamp",
      "('2024-01-01 01:00Z'), ('infinity'), ('-infinity')",
      "guard",
      undefined,
      ["failure", 1],
      ["2024-01-01 01:00:00+00", "infinity", "-infinity"],
    ],
    [
      "timestamptz",
      "timestamp",
      "('infinity'), ('-infinity'), (NULL)",
      "guard",
      undefined,
      undefined,
      ["infinity", "-infinity", null],
    ],
    [
      "timestamptz",
      "timestamp(3)",
      "('2024-01-01 01:00Z'), ('infinity'), ('-infinity'), (NULL)",
      "guard",
      "2000-01-02T03:04:05.123",
      undefined,
      ["2000-01-02 03:04:05.123", "infinity", "-infinity", null],
    ],
    [
      "timestamp",
      "time(3)",
      "('infinity'), ('-infinity'), ('2024-01-01 12:00:00.1234')",
      "accept_loss",
      undefined,
      ["failure", 2],
      ["infinity", "-infinity", "2024-01-01 12:00:00.1234"],
    ],
    [
      "timestamp",
      "time(3)",
      "('infinity'), ('2024-01-01 12:00:00.1234'), (NULL)",
      "guard",
      "00:00:00",
      ["loss", 1],
      ["infinity", "2024-01-01 12:00:00.1234", null],
    ],
    [
      "timestamp",
      "time(3)",
      "('infinity'), ('2024-01-01 12:00:00.1234'), (NULL)",
      "accept_loss",
      "00:00:00",
      undefined,
      ["00:00:00", "12:00:00.123", null],
    ],
    [
      "timestamp",
      "date",
      "('2024-01-01 00:00:00.000001'), ('2024-01-02'), ('infinity'), ('-infinity')",
      "guard",
      undefined,
      ["loss", 1],
      ["2024-01-01 00:00:00.000001", "2024-01-02 00:00:00", "infinity", "-infinity"],
    ],
    [
      "timestamp",
      "date",
      "('2024-01-01 00:00:00.000001'), ('2024-01-02'), ('infinity'), ('-infinity')",
      "accept_loss",
      undefined,
      undefined,
      ["2024-01-01", "2024-01-02", "infinity", "-infinity"],
    ],
    [
      "interval",
      "interval(3)",
      "('2562047788:00:54.775307'), ('-2562047788:00:54.775308'), ('infinity'), ('-infinity')",
      "accept_loss",
      undefined,
      undefined,
      ["2562047788:00:54.775", "-2562047788:00:54.775", "infinity", "-infinity"],
    ],
    [
      "interval",
      "interval(3)",
      "('2562047788:00:54.775308'), ('-2562047788:00:54.775309'), ('infinity')",
      "guard",
      undefined,
      ["failure", 2],
      ["2562047788:00:54.775308", "-2562047788:00:54.775309", "infinity"],
    ],
    [
      "interval",
      "interval(3)",
      "('2562047788:00:54.775308'), ('-2562047788:00:54.775309'), ('infinity')",
      "guard",
      "P1DT2.345S",
      undefined,
      ["1 day 00:00:02.345", "1 day 00:00:02.345", "infinity"],
    ],
    [
      "interval(6)",
      "interval(3)",
      "('2562047788:00:54.775307'), ('-2562047788:00:54.775308'), ('infinity')",
      "guard",
      undefined,
      ["loss", 2],
      ["2562047788:00:54.775307", "-2562047788:00:54.775308", "infinity"],
    ],
    [
      "interval",
      "time",
      "('1 day -24:00'), ('infinity'), ('00:00:00')",
      "guard",
      "00:00:00",
      ["loss", 1],
      ["1 day -24:00:00", "infinity", "00:00:00"],
    ],
    [
      "time",
      "interval(3)",
      "('24:00:00'), ('01:02:03.123')",
      "guard",
      undefined,
      undefined,
      ["24:00:00", "01:02:03.123"],
    ],
    [
      "interval[][]",
      "interval(3)[][]",
      "('{{2562047788:00:54.775308,NULL}}'), ('[-1:-1][4:6]={{-2562047788:00:54.775308,infinity,NULL}}')",
      "accept_loss",
      [["PT1S", null]],
      undefined,
      ["{{00:00:01,NULL}}", "[-1:-1][4:6]={{-2562047788:00:54.775,infinity,NULL}}"],
    ],
    [
      "date[][]",
      "timestamp[][]",
      "('{{294277-01-01,NULL}}'), ('{{294276-12-31,-infinity}}')",
      "guard",
      [["2000-01-01T00:00:00"]],
      undefined,
      ['{{"2000-01-01 00:00:00"}}', '{{"294276-12-31 00:00:00",-infinity}}'],
    ],
    [
      "time[][]",
      "timetz[][]",
      "('{{01:23:45,NULL}}'), ('[-1:-1][4:4]={{NULL}}'), ('{}')",
      "guard",
      [["07:08:09Z"]],
      undefined,
      ["{{07:08:09+00}}", "[-1:-1][4:4]={{NULL}}", "{}"],
    ],
  ] as const) {
    const outcome = reason ? `${reason[0]} guard` : fallback === undefined ? loss : "fallback";
    native(`temporal type change ${source} to ${target}, ${outcome}, ${expected[0]}`, () =>
      server.withDatabase(async (client) => {
        const table = (type: string) =>
          `CREATE TABLE temporal_retype (id integer GENERATED ALWAYS AS IDENTITY, v ${type})`;
        const before = table(source);
        const after = table(target);
        const sql = await Effect.runPromise(guardedRetype(before, after, loss, fallback));
        await execute(
          client,
          `SET TimeZone TO 'UTC'; ${before}; INSERT INTO temporal_retype (v) VALUES ${values}`,
        );
        if (reason) {
          const [kind, count] = reason;
          await expectGuard(
            client,
            sql,
            `type_change_${kind}: public\\.temporal_retype\\.v count=${count}`,
          );
        } else {
          await migrate(client, sql);
        }
        assert.deepEqual(
          (await client.query("SELECT v::text FROM temporal_retype ORDER BY id")).rows.map(
            ({ v }) => v,
          ),
          expected,
        );
        assert.deepEqual(await catalogSnapshot(client), await snapshotOf(reason ? before : after));
      }),
    );
  }

  native("timestamp to date compares the rounded upper bound with midnight", () =>
    server.withDatabase(async (client) => {
      const before = "CREATE TABLE t (v timestamp(0))";
      const after = "CREATE TABLE t (v date)";
      await execute(
        client,
        `CREATE TABLE t (v timestamp);
        INSERT INTO t VALUES ('294276-12-31 23:59:59.999999');
        ALTER TABLE t ALTER v TYPE timestamp(0) USING v::timestamp(0);`,
      );
      await migrate(client, await Effect.runPromise(guardedRetype(before, after)));
      assert.deepEqual((await client.query("SELECT v::text FROM t")).rows, [{ v: "294277-01-01" }]);
    }),
  );

  native("a NULL fallback uses the target column's nullability", () =>
    server.withDatabase(async (client) => {
      const before = "CREATE TABLE t (v bigint NOT NULL)";
      const after = "CREATE TABLE t (v integer)";
      const sql = await Effect.runPromise(guardedRetype(before, after, "guard", null));
      await execute(client, `${before}; INSERT INTO t (v) VALUES (2147483648), (1)`);
      await migrate(client, sql);
      assert.deepEqual((await client.query("SELECT v FROM t ORDER BY v")).rows, [
        { v: 1 },
        { v: null },
      ]);
    }),
  );

  native("STORED narrowing guards the old values and refuses a fallback during generation", () =>
    server.withDatabase(async (client) => {
      const table = (type: string) =>
        `CREATE TABLE t (raw bigint, v ${type} GENERATED ALWAYS AS (raw) STORED)`;
      const before = table("bigint");
      const after = table("integer");
      await assert.rejects(
        Effect.runPromise(guardedRetype(before, after, "guard", 7)),
        /fallback cannot be written/,
      );
      const sql = await Effect.runPromise(guardedRetype(before, after));
      await execute(client, `${before}; INSERT INTO t (raw) VALUES (2147483648)`);
      await expectGuard(client, sql, "type_change_failure: public\\.t\\.v count=1");
      assert.deepEqual((await client.query("SELECT v::text FROM t")).rows, [{ v: "2147483648" }]);
      await client.query("UPDATE t SET raw = 7");
      await migrate(client, sql);
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
    }),
  );

  native("VIRTUAL retypes recompute without asking a question or guarding the old result", () =>
    server.withDatabase(async (client) => {
      const table = (type: string) =>
        `CREATE TABLE t (raw bigint, v ${type} GENERATED ALWAYS AS (raw) VIRTUAL)`;
      const before = table("bigint");
      const after = table("integer");
      const sql = await Effect.runPromise(guardedRetype(before, after));
      assert.doesNotMatch(sql, /guard|USING|-- WARNING:/);
      await execute(client, `${before}; INSERT INTO t (raw) VALUES (7)`);
      await migrate(client, sql);
      assert.deepEqual((await client.query("SELECT v::text FROM t")).rows, [{ v: "7" }]);
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
    }),
  );

  native("varchar narrowing guards explicit truncation and accept_loss permits it", () =>
    server.withDatabase(async (client) => {
      const before = "CREATE TABLE t (v varchar(255))";
      const after = "CREATE TABLE t (v varchar(50))";
      const guard = await Effect.runPromise(guardedRetype(before, after));
      const accept = await Effect.runPromise(guardedRetype(before, after, "accept_loss"));
      await execute(client, `${before}; INSERT INTO t VALUES (repeat('é', 51)), ('fit')`);
      await expectGuard(client, guard, "type_change_loss: public\\.t\\.v count=1");
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(before));
      await migrate(client, accept);
      assert.deepEqual((await client.query('SELECT v FROM t ORDER BY v COLLATE "C"')).rows, [
        { v: "fit" },
        { v: "é".repeat(50) },
      ]);
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
    }),
  );

  native("STORED varchar narrowing guards assignment and forbids fallback", () =>
    server.withDatabase(async (client) => {
      const table = (length: number) =>
        `CREATE TABLE t (raw text, v varchar(${length}) GENERATED ALWAYS AS (raw) STORED)`;
      const before = table(5);
      const after = table(2);
      await assert.rejects(
        Effect.runPromise(guardedRetype(before, after, "guard", "ok")),
        /fallback cannot be written/,
      );
      const guarded = await Effect.runPromise(guardedRetype(before, after));
      await execute(client, `${before}; INSERT INTO t (raw) VALUES ('abc'), ('ab ')`);
      await expectGuard(client, guarded, "type_change_failure: public\\.t\\.v count=1");
      await client.query("DELETE FROM t WHERE raw = 'abc'");
      await expectGuard(client, guarded, "type_change_loss: public\\.t\\.v count=1");
      const accept = await Effect.runPromise(guardedRetype(before, after, "accept_loss"));
      assert.doesNotMatch(accept, /USING/);
      await migrate(client, accept);
      assert.deepEqual((await client.query("SELECT raw, v FROM t")).rows, [
        { raw: "ab ", v: "ab" },
      ]);
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
    }),
  );

  native("json to jsonb guards failure and loss separately", () =>
    server.withDatabase(async (client) => {
      const before = "CREATE TABLE t (id integer PRIMARY KEY, v json)";
      const after = "CREATE TABLE t (id integer PRIMARY KEY, v jsonb)";
      const guard = await Effect.runPromise(guardedRetype(before, after));
      const accept = await Effect.runPromise(
        guardedRetype(before, after, "accept_loss", '{"ok": true}'),
      );
      await execute(
        client,
        `${before}; INSERT INTO t VALUES
        (1, '{"a": 1, "a": 2}'), (2, '{ "a": 2 }'), (3, '1e1000000'), (4, '{"a": 2}')`,
      );
      await expectGuard(client, guard, "type_change_failure: public\\.t\\.v count=1");
      const lossGuard = await Effect.runPromise(
        guardedRetype(before, after, "guard", '{"ok": true}'),
      );
      await expectGuard(client, lossGuard, "type_change_loss: public\\.t\\.v count=2");
      await migrate(client, accept);
      assert.deepEqual((await client.query("SELECT v::text FROM t ORDER BY id")).rows, [
        { v: '{"a": 2}' },
        { v: '{"a": 2}' },
        { v: '{"ok": true}' },
        { v: '{"a": 2}' },
      ]);
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
    }),
  );

  // 1. Corpus migrations: empty → fixture builds the fresh catalog, fixture → empty removes it.
  for (const { file, runnable, setup, text } of corpus) {
    native(`${file}: migrating from an empty database gives a fresh build's catalog`, async () => {
      const after = modelOf(text);
      const up = Effect.runSync(script(upMigration(emptyModel, after), emptyModel, after));
      assert.deepEqual(await snapshotOf(setup, up), await snapshotOf(runnable));
    });
    native(`${file}: migrating to an empty schema gives an empty catalog`, async () => {
      const before = modelOf(text);
      const down = Effect.runSync(script(upMigration(before, emptyModel), before, emptyModel));
      assert.deepEqual(await snapshotOf(runnable, down), await snapshotOf(setup));
    });
  }

  // 2. Pair cases.
  test("the migration pair cases are not empty", () => {
    assert.ok(pairCases().length >= 4);
  });
  for (const name of pairCases()) {
    const directory = new URL(`${name}/`, cases);
    const read = (file: string) => optional(new URL(file, directory));
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const up = upMigration(before, after, caseResolutions(directory));
    const upSql = () => Effect.runSync(script(up, before, after));

    test(`migrations/${name}: the up script equals expected.sql`, () => {
      const expected = new URL("expected.sql", directory);
      if (process.env["UNCUTSQL_UPDATE_GOLDEN"] === "1" || !existsSync(expected)) {
        // A new case gets its golden written once, for review.
        writeFileSync(expected, `${upSql()}\n`);
      }
      assert.equal(`${upSql()}\n`, readFileSync(expected, "utf8"));
    });

    native(
      `migrations/${name}: up gives the after catalog, keeps data, and down restores`,
      async () => {
        // The unmanaged side (ADR 0024): `setup.sql` runs first, and `DECLARE` statements are not run.
        const setupSql = read("setup.sql") ?? "";
        const runs = (text: string) =>
          `${setupSql}\n${text.replace(/^DECLARE EXTERNAL\b[^;]*;/gim, "")}`;
        const beforeSql = runs(read("before.sql")!);
        const afterSql = runs(read("after.sql")!);
        const fresh = await snapshotOf(afterSql);
        const original = await snapshotOf(beforeSql);
        const down = downMigration(up);
        await server.withDatabase(async (client) => {
          await execute(client, beforeSql);
          await execute(client, read("seed.sql") ?? "");
          await migrate(client, upSql());
          assert.deepEqual(await catalogSnapshot(client), fresh);
          await execute(client, read("check.sql") ?? "");
          if (typeof down === "string") {
            return;
          }
          await migrate(client, Effect.runSync(script(down, after, before)));
          assert.deepEqual(await catalogSnapshot(client), original);
        });
      },
    );
  }

  // 3. Drop guards (ADR 0004 Decision 4) and one-way changes that no pair case can reverse.
  const guardBefore = modelOf(
    `CREATE TABLE audit (id integer, note text); CREATE TABLE keep (a integer, "my note" text)`,
  );
  const guardAfter = modelOf("CREATE TABLE keep (a integer)");
  const guardedSql = () =>
    Effect.runSync(
      script(
        upMigration(guardBefore, guardAfter, {
          "public.audit": { action: "drop_if_empty" },
          "public.keep.my note": { action: "drop_if_empty" },
        }),
        guardBefore,
        guardAfter,
      ),
    );
  const guardSetup = `CREATE TABLE audit (id integer, note text);
    CREATE TABLE keep (a integer, "my note" text); INSERT INTO keep (a) VALUES (1)`;

  native("drop guards let a migration drop an empty table and column", async () => {
    const fresh = await snapshotOf("CREATE TABLE keep (a integer)");
    await server.withDatabase(async (client) => {
      await execute(client, guardSetup);
      await execute(client, guardedSql());
      assert.deepEqual(await catalogSnapshot(client), fresh);
      assert.equal((await client.query("SELECT a FROM keep")).rows.length, 1);
    });
  });

  for (const [data, reason] of [
    ["INSERT INTO audit (id) VALUES (1)", "drop_if_empty: public.audit contains data"],
    [`UPDATE keep SET "my note" = 'x'`, "drop_if_empty: public.keep.my note contains data"],
  ] as const) {
    native(`a drop guard aborts on data with "${reason}" in DETAIL`, async () => {
      const original = await snapshotOf(guardSetup);
      await server.withDatabase(async (client) => {
        await execute(client, guardSetup);
        await execute(client, data);
        await assert.rejects(client.query(guardedSql()), (error: Error & { detail?: string }) => {
          assert.match(error.message, /__uncutsql_drop_guard/);
          assert.ok(error.detail?.includes(reason), error.detail);
          return true;
        });
        await client.query("ROLLBACK");
        assert.deepEqual(await catalogSnapshot(client), original);
      });
    });
  }

  // 4. Sequences (ADR 0022 Decision 5).
  const scriptOf = (beforeSql: string, afterSql: string) => {
    const before = modelOf(beforeSql);
    const after = modelOf(afterSql);
    return Effect.runSync(script(upMigration(before, after), before, after));
  };

  native(
    "serial and identity switches in one transaction restart at START (P4b, P4e)",
    async () => {
      const beforeSql = `CREATE TABLE a (id serial PRIMARY KEY);
      CREATE TABLE b (id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY)`;
      const afterSql = `CREATE TABLE a (id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY);
      CREATE TABLE b (id serial PRIMARY KEY)`;
      const sql = scriptOf(beforeSql, afterSql);
      assert.match(sql, /^-- WARNING: Column public\.a\.id switches .* restarts at START \(1\)/m);
      assert.match(sql, /^-- WARNING: Column public\.b\.id switches .* restarts at START \(1\)/m);
      assert.equal(sql.match(/^BEGIN;$/gm)?.length, 1);
      const fresh = await snapshotOf(afterSql);
      await server.withDatabase(async (client) => {
        await execute(client, beforeSql);
        await execute(client, "INSERT INTO a DEFAULT VALUES; INSERT INTO a DEFAULT VALUES");
        await execute(client, "INSERT INTO b DEFAULT VALUES; INSERT INTO b DEFAULT VALUES");
        await execute(client, sql);
        assert.deepEqual(await catalogSnapshot(client), fresh);
        const next = await client.query(
          "SELECT nextval('a_id_seq') AS a, nextval('b_id_seq') AS b",
        );
        assert.deepEqual(next.rows, [{ a: "1", b: "1" }]);
      });
    },
  );

  native(
    "ALTER SEQUENCE parameter changes roll back with the transaction (invariant 4)",
    async () => {
      const beforeSql = "CREATE SEQUENCE s; CREATE TABLE t (id serial)";
      const afterSql =
        "CREATE SEQUENCE s AS integer START 50 INCREMENT 5 MAXVALUE 1000 CACHE 3 CYCLE; CREATE TABLE t (id bigserial)";
      const sql = scriptOf(beforeSql, afterSql);
      assert.match(sql, /^ALTER SEQUENCE public\.s AS INTEGER /m);
      assert.match(sql, /^ALTER SEQUENCE public\.t_id_seq AS BIGINT;$/m);
      const original = await snapshotOf(beforeSql);
      await server.withDatabase(async (client) => {
        await execute(client, `${beforeSql}; SELECT nextval('s')`);
        await execute(client, sql.replace(/COMMIT;$/, "ROLLBACK;"));
        assert.deepEqual(await catalogSnapshot(client), original);
        assert.deepEqual((await client.query("SELECT nextval('s') AS v")).rows, [{ v: "2" }]);
      });
    },
  );

  // P7b: PostgreSQL checks START and the current value against the new bounds. START moves with
  // them in the same statement, but the current value is data state: lowering never RESTARTs, so
  // a bound that excludes the current value fails the whole migration.
  native(
    "a new MINVALUE applies with START when the current value is within it (P7b)",
    async () => {
      const beforeSql = "CREATE SEQUENCE s START 5";
      const afterSql = "CREATE SEQUENCE s MINVALUE 3 START 3";
      const sql = scriptOf(beforeSql, afterSql);
      assert.match(sql, /^ALTER SEQUENCE public\.s MINVALUE 3 START WITH 3;$/m);
      const fresh = await snapshotOf(afterSql);
      await server.withDatabase(async (client) => {
        await execute(client, beforeSql);
        await execute(client, sql);
        assert.deepEqual(await catalogSnapshot(client), fresh);
        assert.deepEqual((await client.query("SELECT nextval('s') AS v")).rows, [{ v: "5" }]);
      });
    },
  );

  native("a new MINVALUE above the current value fails and rolls back (P7b)", async () => {
    const beforeSql = "CREATE SEQUENCE s";
    const sql = scriptOf(beforeSql, "CREATE SEQUENCE s MINVALUE 3");
    assert.match(sql, /^ALTER SEQUENCE public\.s MINVALUE 3 START WITH 3;$/m);
    const original = await snapshotOf(beforeSql);
    await server.withDatabase(async (client) => {
      await execute(client, beforeSql);
      await assert.rejects(client.query(sql), /RESTART value \(1\) cannot be less than MINVALUE/);
      await client.query("ROLLBACK");
      assert.deepEqual(await catalogSnapshot(client), original);
    });
  });

  // 5. Functions (ADR 0023 Decision 6). Each case applies natively and gives the after catalog;
  // when lowering drops and creates, CREATE OR REPLACE is shown to fail (P7, P14).
  const functionCases: readonly {
    readonly after: string;
    readonly before: string;
    readonly inPlace: boolean;
    readonly name: string;
  }[] = [
    {
      after:
        "CREATE FUNCTION f(a integer DEFAULT 2) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      before:
        "CREATE FUNCTION f(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      inPlace: true,
      name: "a changed default",
    },
    {
      after:
        "CREATE FUNCTION f(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      before: "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      inPlace: true,
      name: "an added default",
    },
    {
      after: "CREATE FUNCTION f() RETURNS TABLE (b integer) LANGUAGE sql AS $$ SELECT 1 $$",
      before: "CREATE FUNCTION f() RETURNS TABLE (a integer) LANGUAGE sql AS $$ SELECT 1 $$",
      inPlace: true,
      name: "a renamed single TABLE column",
    },
    {
      after: "CREATE FUNCTION f(x integer, OUT z integer) LANGUAGE sql AS $$ SELECT x $$",
      before: "CREATE FUNCTION f(x integer, OUT y integer) LANGUAGE sql AS $$ SELECT x $$",
      inPlace: true,
      name: "a renamed single OUT argument",
    },
    {
      after:
        "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE plpgsql AS $$ BEGIN RETURN a; END $$",
      before:
        "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql STABLE STRICT SECURITY DEFINER PARALLEL SAFE COST 7 SET search_path = public AS $$ SELECT a $$",
      inPlace: true,
      name: "every attribute reset",
    },
    {
      after: "CREATE FUNCTION f(a integer) RETURNS bigint LANGUAGE sql AS $$ SELECT a $$",
      before: "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      inPlace: false,
      name: "a changed return type",
    },
    {
      after: "CREATE FUNCTION f(a integer) RETURNS SETOF integer LANGUAGE sql AS $$ SELECT a $$",
      before: "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      inPlace: false,
      name: "a result that becomes a set",
    },
    {
      after: "CREATE FUNCTION f(b integer) RETURNS integer LANGUAGE sql AS $$ SELECT b $$",
      before: "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      inPlace: false,
      name: "a renamed input argument",
    },
    {
      after: "CREATE FUNCTION f(a integer) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      before:
        "CREATE FUNCTION f(a integer DEFAULT 1) RETURNS integer LANGUAGE sql AS $$ SELECT a $$",
      inPlace: false,
      name: "a removed default",
    },
    {
      after: "CREATE FUNCTION f(OUT x integer, OUT z integer) LANGUAGE sql AS $$ SELECT 1, 2 $$",
      before: "CREATE FUNCTION f(OUT x integer, OUT y integer) LANGUAGE sql AS $$ SELECT 1, 2 $$",
      inPlace: false,
      name: "a renamed one of two OUT arguments",
    },
    {
      after:
        "CREATE FUNCTION f() RETURNS TABLE (a integer, c integer) LANGUAGE sql AS $$ SELECT 1, 2 $$",
      before:
        "CREATE FUNCTION f() RETURNS TABLE (a integer, b integer) LANGUAGE sql AS $$ SELECT 1, 2 $$",
      inPlace: false,
      name: "a renamed one of two TABLE columns",
    },
  ];
  for (const { after: afterSql, before: beforeSql, inPlace, name } of functionCases) {
    native(`function migration with ${name} (P7, P14)`, async () => {
      const sql = scriptOf(beforeSql, afterSql);
      assert.equal(/^CREATE OR REPLACE FUNCTION /m.test(sql), inPlace, sql);
      assert.equal(/^DROP FUNCTION /m.test(sql), !inPlace, sql);
      const fresh = await snapshotOf(afterSql);
      await server.withDatabase(async (client) => {
        await execute(client, beforeSql);
        if (!inPlace) {
          await client.query("BEGIN");
          await assert.rejects(
            client.query(afterSql.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION")),
            /cannot (change|remove)/,
          );
          await client.query("ROLLBACK");
        }
        await migrate(client, sql);
        assert.deepEqual(await catalogSnapshot(client), fresh);
      });
    });
  }

  native("a migration creates an sql function before the table its body reads (P10)", async () => {
    const afterSql = `CREATE TABLE item (n integer);
      CREATE FUNCTION total() RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT sum(n) FROM public.item $$`;
    const sql = scriptOf("", afterSql);
    assert.ok(sql.indexOf("CREATE FUNCTION") < sql.indexOf("CREATE TABLE"), sql);
    const fresh = await snapshotOf(afterSql);
    await server.withDatabase(async (client) => {
      await migrate(client, sql);
      assert.deepEqual(await catalogSnapshot(client), fresh);
      await client.query("INSERT INTO item VALUES (2), (3)");
      assert.deepEqual((await client.query("SELECT total() AS t")).rows, [{ t: "5" }]);
    });
  });

  // The violating variant of the `function-body-change` pair case (P8).
  native("a body change that breaks a CHECK on existing rows rolls back (P8)", async () => {
    const directory = new URL("function-body-change/", cases);
    const before = caseModel(directory, "before");
    const after = caseModel(directory, "after");
    const sql = Effect.runSync(script(upMigration(before, after), before, after));
    assert.equal(sql.match(/^BEGIN;$/gm)?.length, 1);
    const beforeSql = readFileSync(new URL("before.sql", directory), "utf8");
    const original = await snapshotOf(beforeSql);
    await server.withDatabase(async (client) => {
      await execute(client, beforeSql);
      // 40 satisfies the CHECK under `$1 * 2` (80) and breaks it under `$1 * 3` (120).
      await execute(client, "INSERT INTO t (a) SELECT generate_series(1, 40)");
      await assert.rejects(migrate(client, sql), /"t_k_check" of relation "t" is violated/);
      await client.query("ROLLBACK");
      assert.deepEqual(await catalogSnapshot(client), original);
      await client.query("SET enable_seqscan = off");
      assert.deepEqual((await client.query("SELECT a FROM t WHERE k(a) = 60")).rows, [{ a: 30 }]);
      assert.deepEqual((await client.query("SELECT k(40) AS k")).rows, [{ k: 80 }]);
    });
  });

  // 6. Enum types (ADR 0028 Decision 4).
  /** The labels of an enum type, in sort order; empty when there is no such type. */
  const labelsOf = async (client: Client, type: string): Promise<readonly string[]> =>
    (
      await client.query(
        `SELECT enumlabel::text AS label FROM pg_enum
          WHERE enumtypid = to_regtype($1) ORDER BY enumsortorder`,
        [type],
      )
    ).rows.map((row: { label: string }) => row.label);

  native("added enum labels take their positions and are usable once committed", async () => {
    const beforeSql = "CREATE TYPE s AS ENUM ('b', 'd'); CREATE TABLE t (v s)";
    const afterSql = `CREATE TYPE s AS ENUM ('b', 'd');
      ALTER TYPE s ADD VALUE 'a' BEFORE 'b';
      ALTER TYPE s ADD VALUE 'c' AFTER 'b';
      ALTER TYPE s ADD VALUE 'e';
      ALTER TYPE s ADD VALUE 'f' AFTER 'e';
      CREATE TABLE t (v s)`;
    const sql = scriptOf(beforeSql, afterSql);
    assert.match(sql, /^ALTER TYPE public\.s ADD VALUE 'c' BEFORE 'd';$/m);
    const fresh = await snapshotOf(afterSql);
    await server.withDatabase(async (client) => {
      await execute(client, `${beforeSql}; INSERT INTO t VALUES ('d'), ('b')`);
      await migrate(client, sql);
      assert.deepEqual(await catalogSnapshot(client), fresh);
      await client.query("INSERT INTO t VALUES ('f'), ('c'), ('a'), ('e')");
      const { rows } = await client.query("SELECT v::text AS v FROM t ORDER BY t.v");
      assert.deepEqual(
        rows.map((row: { v: string }) => row.v),
        ["a", "b", "c", "d", "e", "f"],
      );
    });
  });

  /** Dependents of the enum `type`, whose first label is `open`. */
  const enumDependents = (type: string, open: string) => `
    CREATE TYPE ${type} AS ENUM ('${open}', 'done');
    CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
    CREATE TABLE t (
      id integer,
      v ${type} DEFAULT '${open}',
      many ${type}[] DEFAULT '{${open},done}',
      CONSTRAINT known CHECK (v IN ('${open}', 'done'))
    );
    CREATE INDEX t_open ON t (id) WHERE v = '${open}';
    CREATE VIEW w AS SELECT id, v FROM t WHERE v = '${open}';
    CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW WHEN (new.v = '${open}')
      EXECUTE FUNCTION touch();
    CREATE FUNCTION keep(s ${type}, d ${type} DEFAULT '${open}'::${type}) RETURNS ${type}
      LANGUAGE plpgsql AS 'BEGIN RETURN s; END'`;

  /** Migrates a database with rows from one document to another, and compares with a fresh build. */
  const renameEnum = async (
    beforeSql: string,
    afterSql: string,
    resolutions: Parameters<typeof upMigration>[2],
    expected: readonly string[],
  ) => {
    const before = modelOf(beforeSql);
    const after = modelOf(afterSql);
    const sql = Effect.runSync(script(upMigration(before, after, resolutions), before, after));
    assert.deepEqual(sql.match(/^(?!BEGIN|COMMIT|--).+;$/gm), expected);
    const fresh = await snapshotOf(afterSql);
    await server.withDatabase(async (client) => {
      await execute(client, `${beforeSql}; INSERT INTO t (id) VALUES (1)`);
      await migrate(client, sql);
      assert.deepEqual(await catalogSnapshot(client), fresh);
      const { rows } = await client.query("SELECT keep(v)::text AS v FROM w");
      assert.equal(rows.length, 1);
    });
  };

  native("a value rename is carried into every dependent (P4)", async () => {
    await renameEnum(
      enumDependents("s", "open"),
      enumDependents("s", "new"),
      { "public.s.open": { action: "rename", target: "new" } },
      ["ALTER TYPE public.s RENAME VALUE 'open' TO 'new';"],
    );
  });

  native("a type rename is carried into columns and function signatures (P4)", async () => {
    await renameEnum(
      enumDependents("s", "open"),
      enumDependents("state", "open"),
      { "public.s": { action: "rename", target: "state" } },
      ["ALTER TYPE public.s RENAME TO state;"],
    );
  });

  /** A table whose column `c` has the type `type`, with every object a retype rebuilds. */
  const retypeTable = (type: string) => `
    CREATE TABLE t (
      id integer,
      c ${type} DEFAULT 'a',
      CONSTRAINT known CHECK (c <> 'b')
    );
    CREATE INDEX t_partial ON t (id) WHERE c = 'a';
    CREATE INDEX t_plain ON t (c);
    CREATE VIEW w AS SELECT id, c FROM t WHERE c = 'a'`;

  /** Migrates a database with the row `(1, 'a')`, and compares it with a fresh build. */
  const retype = async (
    beforeSql: string,
    afterSql: string,
    resolutions?: Parameters<typeof upMigration>[2],
    check?: (client: Client) => Promise<void>,
  ) => {
    const before = modelOf(beforeSql);
    const after = modelOf(afterSql);
    const sql = Effect.runSync(script(upMigration(before, after, resolutions), before, after));
    const fresh = await snapshotOf(afterSql);
    await server.withDatabase(async (client) => {
      await execute(client, `${beforeSql}; INSERT INTO t (id) VALUES (1)`);
      await migrate(client, sql);
      assert.deepEqual(await catalogSnapshot(client), fresh);
      await client.query("INSERT INTO t (id) VALUES (2)");
      const { rows } = await client.query("SELECT id, c::text AS c FROM w ORDER BY id");
      assert.deepEqual(rows, [
        { c: "a", id: 1 },
        { c: "a", id: 2 },
      ]);
      await check?.(client);
    });
  };

  native("a column is retyped from one enum to another, with its dependents", async () => {
    const document = (type: string, labels: string) => `
      CREATE TYPE ${type} AS ENUM (${labels});
      ${retypeTable(type)};
      CREATE TABLE many (v ${type}[] DEFAULT '{a,b}')`;
    await retype(document("s", "'a', 'b'"), document("s2", "'b', 'a', 'c'"), {
      "public.s": { action: "drop" },
    });
  });

  native("text columns are retyped to an enum", async () => {
    const type = "CREATE TYPE s AS ENUM ('a', 'b');";
    for (const text of ["text", "varchar(5)", "char(1)"]) {
      await retype(`${type} ${retypeTable(text)}`, `${type} ${retypeTable("s")}`, {
        "type_change_failure:public.t.c": { action: "accept_failure" },
      });
    }
  });

  native("enum columns are retyped to text and varchar(n)", async () => {
    const type = "CREATE TYPE s AS ENUM ('a', 'b');";
    for (const text of ["text", "varchar(5)"]) {
      await retype(`${type} ${retypeTable("s")}`, `${type} ${retypeTable(text)}`);
      // With the type dropped in the same migration: nothing still depends on it.
      await retype(`${type} ${retypeTable("s")}`, retypeTable(text));
    }
  });

  // Why every enum retype drops the default and rebuilds the CHECK constraints and predicates.
  native("PostgreSQL keeps the old enum in what a retype to text leaves in place", async () => {
    await server.withDatabase(async (client) => {
      await execute(client, "CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (c s DEFAULT 'a')");
      await client.query("ALTER TABLE t ALTER COLUMN c TYPE text");
      const { rows } = await client.query(
        "SELECT pg_get_expr(adbin, adrelid) AS expression FROM pg_attrdef",
      );
      // The conversion is implicit, so it is not printed; the dependency on `s` stays.
      assert.deepEqual(rows, [{ expression: "'a'::s" }]);
      await assert.rejects(client.query("DROP TYPE s"), /other objects depend on it/);
    });
    for (const dependent of [
      "ALTER TABLE t ADD CHECK (c <> 'a')",
      "CREATE INDEX ON t (id) WHERE c = 'a'",
    ]) {
      await server.withDatabase(async (client) => {
        await execute(
          client,
          `CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (id integer, c s); ${dependent}`,
        );
        await assert.rejects(
          client.query("ALTER TABLE t ALTER COLUMN c TYPE text"),
          /operator does not exist: text (<>|=) s/,
          dependent,
        );
      });
    }
  });

  native("PostgreSQL refuses USING on a generated column", async () => {
    await server.withDatabase(async (client) => {
      await execute(
        client,
        "CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (c text GENERATED ALWAYS AS ('a') STORED)",
      );
      await assert.rejects(
        client.query("ALTER TABLE t ALTER COLUMN c TYPE s USING c::s"),
        /cannot specify USING when altering type of generated column/,
      );
      await assert.rejects(
        client.query("ALTER TABLE t ALTER COLUMN c TYPE s"),
        /cannot be cast automatically/,
      );
    });
  });

  native("text to enum guards missing labels and fallback replaces exactly those rows", () =>
    server.withDatabase(async (client) => {
      const table = (type: string) =>
        `CREATE TYPE s AS ENUM ('a', 'it''s'); CREATE TABLE t (id integer PRIMARY KEY, v ${type})`;
      const before = table("text");
      const after = table("s");
      const guard = await Effect.runPromise(guardedRetype(before, after));
      const fallback = await Effect.runPromise(guardedRetype(before, after, "guard", "it's"));
      assert.match(fallback, /THEN v::TEXT::public\.s ELSE 'it''s'::public\.s/);
      assert.match(fallback, /rewritten under an ACCESS EXCLUSIVE lock/);
      assert.doesNotMatch(fallback, /the migration fails/);
      await execute(
        client,
        `${before}; INSERT INTO t VALUES (1, 'a'), (2, 'a '), (3, 'A'), (4, NULL)`,
      );
      await expectGuard(client, guard, "type_change_failure: public\\.t\\.v count=2");
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(before));
      await migrate(client, fallback);
      assert.deepEqual((await client.query("SELECT v::text FROM t ORDER BY id")).rows, [
        { v: "a" },
        { v: "it's" },
        { v: "it's" },
        { v: null },
      ]);
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
    }),
  );

  native(
    "enum array fallback replaces the whole value and preserves fitting bounds and NULLs",
    () =>
      server.withDatabase(async (client) => {
        const table = (type: string) =>
          `CREATE TYPE s AS ENUM ('a', 'x '); CREATE TABLE t (id integer PRIMARY KEY, v ${type}[][])`;
        const before = table("character(3)");
        const after = table("s");
        const guard = await Effect.runPromise(guardedRetype(before, after));
        const fallback = await Effect.runPromise(
          guardedRetype(before, after, "guard", [["x ", null]]),
        );
        await execute(
          client,
          `${before}; INSERT INTO t VALUES
        (1, '[0:1][4:5]={{a,NULL},{a,a}}'), (2, '{{a,x},{x,a}}'), (3, NULL), (4, '{}')`,
        );
        await expectGuard(client, guard, "type_change_failure: public\\.t\\.v count=1");
        await migrate(client, fallback);
        assert.deepEqual((await client.query("SELECT v::text FROM t ORDER BY id")).rows, [
          { v: "[0:1][4:5]={{a,NULL},{a,a}}" },
          { v: '{{"x ",NULL}}' },
          { v: null },
          { v: "{}" },
        ]);
        assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
      }),
  );

  native("enum to enum with all source labels converts without a guard", () =>
    server.withDatabase(async (client) => {
      const table = (type: string) =>
        `CREATE TYPE source AS ENUM ('a', 'x '); CREATE TYPE target AS ENUM ('x ', 'a', 'b');
          CREATE TABLE t (v ${type})`;
      const before = table("source");
      const after = table("target");
      const sql = await Effect.runPromise(guardedRetype(before, after));
      assert.doesNotMatch(sql, /type_change_|__uncutsql_drop_guard/);
      await execute(client, `${before}; INSERT INTO t VALUES ('x ')`);
      await migrate(client, sql);
      assert.deepEqual((await client.query("SELECT v::text FROM t")).rows, [{ v: "x " }]);
      assert.deepEqual(await catalogSnapshot(client), await snapshotOf(after));
    }),
  );

  for (const [target, risk] of [
    ["target", "failure"],
    ["varchar(1)", "loss"],
  ] as const) {
    native(`enum rename before retype to ${target} is guarded using the renamed label`, () =>
      server.withDatabase(async (client) => {
        const table = (label: string, type: string) =>
          `CREATE TYPE source AS ENUM ('${label}'); CREATE TYPE target AS ENUM ('a'); CREATE TABLE t (v ${type})`;
        const before = table("a", "source");
        const after = table("too_long", target);
        const sql = await Effect.runPromise(
          guardedRetype(before, after, "guard", undefined, "too_long"),
        );
        assert.ok(sql.indexOf("RENAME VALUE") < sql.indexOf(`type_change_${risk}`));
        await execute(client, `${before}; INSERT INTO t VALUES ('a')`);
        await expectGuard(client, sql, `type_change_${risk}: public\\.t\\.v count=1`);
        assert.deepEqual((await client.query("SELECT v::text FROM t")).rows, [{ v: "a" }]);
        assert.deepEqual(await catalogSnapshot(client), await snapshotOf(before));
      }),
    );
  }

  native("a value is removed through a new type, which is then renamed back", async () => {
    const document = (type: string, labels: string) =>
      `CREATE TYPE ${type} AS ENUM (${labels}); ${retypeTable(type)}`;
    const versions = [
      document("s", "'a', 'b', 'gone'"),
      document("s2", "'a', 'b'"),
      document("s", "'a', 'b'"),
    ].map((sql) => ({ model: modelOf(sql), sql }));
    const resolutions: readonly Parameters<typeof upMigration>[2][] = [
      {
        "public.s": { action: "drop" },
        "type_change_failure:public.t.c": { action: "accept_failure" },
      },
      { "public.s2": { action: "rename", target: "s" } },
    ];
    const scripts = resolutions.map((answers, index) => {
      const [before, after] = [versions[index]!.model, versions[index + 1]!.model];
      return Effect.runSync(script(upMigration(before, after, answers), before, after));
    });
    assert.deepEqual(scripts[1]!.match(/^(?!BEGIN|COMMIT|--).+;$/gm), [
      "ALTER TYPE public.s2 RENAME TO s;",
    ]);
    await server.withDatabase(async (client) => {
      await execute(client, `${versions[0]!.sql}; INSERT INTO t (id) VALUES (1)`);
      for (const [index, sql] of scripts.entries()) {
        await migrate(client, sql);
        assert.deepEqual(await catalogSnapshot(client), await snapshotOf(versions[index + 1]!.sql));
      }
      assert.deepEqual(await labelsOf(client, "public.s"), ["a", "b"]);
      assert.deepEqual((await client.query("SELECT c::text AS c FROM w")).rows, [{ c: "a" }]);
    });
  });

  // The plans that `NewEnumValueUsed` refuses, run by hand.
  native("PostgreSQL refuses a use of a value added in the same transaction (P2)", async () => {
    const uses = [
      "ALTER TABLE t ALTER COLUMN v SET DEFAULT 'b'",
      "ALTER TABLE t ADD CHECK (v <> 'b')",
      "CREATE INDEX ON t (id) WHERE v = 'b'",
      "CREATE INDEX ON t ((v = 'b'))",
      "CREATE VIEW w AS SELECT id FROM t WHERE v = 'b'",
      "CREATE TRIGGER tr BEFORE UPDATE ON t FOR EACH ROW WHEN (new.v = 'b') EXECUTE FUNCTION touch()",
      "CREATE FUNCTION f(a s DEFAULT 'b'::s) RETURNS integer LANGUAGE plpgsql AS 'BEGIN RETURN 1; END'",
    ];
    await server.withDatabase(async (client) => {
      await execute(
        client,
        `CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (id integer, v s);
         CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'`,
      );
      for (const use of uses) {
        await client.query("BEGIN");
        await client.query("ALTER TYPE s ADD VALUE 'b'");
        await assert.rejects(client.query(use), /unsafe use of new value "b"/, use);
        await client.query("ROLLBACK");
      }
    });
  });

  native("a type is dropped after its last column in the same migration (P5)", async () => {
    const beforeSql = "CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (id integer, v s DEFAULT 'a')";
    const afterSql = "CREATE TABLE t (id integer)";
    const sql = scriptOf(beforeSql, afterSql);
    assert.ok(sql.indexOf("DROP COLUMN v") < sql.indexOf("DROP TYPE public.s;"), sql);
    const fresh = await snapshotOf(afterSql);
    await server.withDatabase(async (client) => {
      await execute(client, beforeSql);
      await migrate(client, sql);
      assert.deepEqual(await catalogSnapshot(client), fresh);
    });
  });

  native("a failing migration restores the enum type (invariant 4)", async () => {
    const beforeSql = "CREATE TYPE s AS ENUM ('a'); CREATE TABLE t (v s, n integer)";
    const before = modelOf(beforeSql);
    const after = modelOf(
      `CREATE TYPE s AS ENUM ('z', 'b'); CREATE TYPE other AS ENUM ('x');
       CREATE TABLE t (v s, n integer NOT NULL)`,
    );
    const sql = Effect.runSync(
      script(
        upMigration(before, after, { "public.s.a": { action: "rename", target: "z" } }),
        before,
        after,
      ),
    );
    assert.match(sql, /^ALTER TYPE public\.s ADD VALUE 'b';$/m);
    const original = await snapshotOf(beforeSql);
    await server.withDatabase(async (client) => {
      await execute(client, `${beforeSql}; INSERT INTO t (v) VALUES ('a')`);
      await assert.rejects(migrate(client, sql), /column "n" of relation "t" contains null values/);
      await client.query("ROLLBACK");
      assert.deepEqual(await catalogSnapshot(client), original);
      assert.deepEqual(await labelsOf(client, "public.s"), ["a"]);
    });
  });

  native("dropping a stored generation keeps the computed values", async () => {
    const beforeSql = "CREATE TABLE t (a integer, b integer GENERATED ALWAYS AS (a * 2) STORED)";
    const afterSql = "CREATE TABLE t (a integer, b integer DEFAULT 0)";
    const before = modelOf(beforeSql);
    const after = modelOf(afterSql);
    const fresh = await snapshotOf(afterSql);
    await server.withDatabase(async (client) => {
      await execute(client, `${beforeSql}; INSERT INTO t (a) VALUES (3)`);
      await execute(client, Effect.runSync(script(upMigration(before, after), before, after)));
      assert.deepEqual(await catalogSnapshot(client), fresh);
      assert.deepEqual((await client.query("SELECT a, b FROM t")).rows, [{ a: 3, b: 6 }]);
    });
  });
};
