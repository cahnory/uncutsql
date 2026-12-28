// Maintenance and session commands (ADR 0075 Decisions 9 and 11, PGS-06-2): the parse refusals are
// PostgreSQL's, an option written twice takes the last value, and a read-only transaction accepts
// them all. Replay of VACUUM, ANALYZE and CHECKPOINT (PGS-06-4) refuses what PostgreSQL refuses and
// costs the relations it rewrites; that of CLUSTER and REINDEX (PGS-06-5) leaves the clustering
// indexes and index tablespaces PostgreSQL leaves. Registered by `native.test.ts`.
import assert from "node:assert/strict";

import { Effect, Result } from "effect";
import type pg from "pg";

import type { DiffDiagnostic } from "@uncutsql/core";

import { dialect } from "../../src/index.ts";
import { indexState } from "../index-maintenance-state.ts";
import { optionRefusals, syntaxRefusals } from "../maintenance-forms.ts";
import {
  optionRefusals as acceptedOptions,
  beforeBlock,
  blockedRuns,
  clusterRuns,
  costTables,
  indexAccepted,
  indexedTables,
  indexRefusals,
  lockRuns,
  nameRefusals,
  reindexRuns,
  rewriteCases,
  skipped,
  vacuumOptionRefusals,
} from "../maintenance-runs.ts";
import type { Native } from "./expand-contract.ts";
import type { NativeServer } from "./server.ts";

/** The message PostgreSQL refuses `sql` with, `undefined` when it runs. */
const refusal = async (client: pg.Client, sql: string): Promise<string | undefined> => {
  try {
    await client.query(sql);
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
};

/** The diagnostics replay gives `sql`. */
const replayed = (sql: string): readonly string[] => {
  const result = Effect.runSync(
    Effect.result(dialect.toDatabaseSchema(Effect.runSync(dialect.parse(sql)), "after")),
  );
  return Result.isSuccess(result)
    ? []
    : (result.failure as unknown as { diagnostics: readonly DiffDiagnostic[] }).diagnostics.map(
        ({ message }) => message,
      );
};

/** The relations replay says `sql` rewrites after `costTables`, sorted. */
const costed = (sql: string): readonly string[] =>
  (
    Effect.runSync(dialect.toDataFlow!(Effect.runSync(dialect.parse(`${costTables}; ${sql};`)))).at(
      -1,
    )!.costs ?? []
  )
    .flatMap((item) => (item._tag === "Rewrite" ? [item.table.name] : []))
    .toSorted();

/** The file of each relation with storage in `public`. */
const files = async (client: pg.Client) => {
  const { rows } = await client.query<{ name: string; node: number }>(
    `SELECT relname AS name, relfilenode AS node FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'm')`,
  );
  return new Map(rows.map(({ name, node }) => [name, node]));
};

const setup = async (client: pg.Client) => {
  await client.query("CREATE TABLE t (a integer)");
  await client.query("CREATE INDEX i ON t (a)");
};

/** The tablespace of the runs, in place of the `fast` they write. */
const space = "uncutsql_reindex_ts";

/** The clustering indexes and index tablespaces of the catalog, as `indexState` lists them. */
const catalogState = async (client: pg.Client) => {
  const names = async (sql: string) =>
    (await client.query<{ name: string }>(sql)).rows.map(({ name }) => name).toSorted();
  return {
    clustered: await names(
      `SELECT t.relname || '.' || c.relname AS name FROM pg_index x
       JOIN pg_class c ON c.oid = x.indexrelid JOIN pg_class t ON t.oid = x.indrelid
       WHERE x.indisclustered AND c.relnamespace = 'public'::regnamespace`,
    ),
    moved: await names(
      `SELECT c.relname || ':' || s.spcname AS name FROM pg_class c
       JOIN pg_tablespace s ON s.oid = c.reltablespace
       WHERE c.relkind IN ('i', 'I')
         AND c.relnamespace IN ('public'::regnamespace, 'sc'::regnamespace)`,
    ),
  };
};

const replayedState = (statements: readonly string[]) =>
  indexState(
    Effect.runSync(
      dialect.toDatabaseSchema(
        Effect.runSync(
          dialect.parse(
            [`DECLARE EXTERNAL TABLESPACE ${space}`, indexedTables, ...statements].join(";\n"),
          ),
        ),
        "after",
      ),
    ),
  );

/** The strongest lock replay costs on each relation, as `pg_locks` names the modes. */
const costedLocks = (sql: string) =>
  (
    Effect.runSync(
      dialect.toDataFlow!(Effect.runSync(dialect.parse(`${indexedTables}; ${sql};`))),
    ).at(-1)!.costs ?? []
  )
    .flatMap((item) =>
      item._tag === "Lock"
        ? [`${item.table!.name}:${item.mode === "SHARE" ? "ShareLock" : "AccessExclusiveLock"}`]
        : [],
    )
    .toSorted();

export const maintenanceTests = (native: Native, server: NativeServer) => {
  const compareRuns = (runs: readonly (readonly string[])[]) =>
    server.withDatabase(async (client) => {
      if (server.config.kind !== "embedded") {
        return;
      }
      await client.query("SET allow_in_place_tablespaces = on");
      await client.query(`CREATE TABLESPACE ${space} LOCATION ''`);
      try {
        for (const written of runs) {
          const statements = written.map((sql) =>
            sql.replace("TABLESPACE fast", `TABLESPACE ${space}`),
          );
          await server.withDatabase(async (own) => {
            for (const sql of [indexedTables, ...statements]) {
              await own.query(sql);
            }
            assert.deepEqual(
              replayedState(statements),
              await catalogState(own),
              written.join("; "),
            );
          });
        }
      } finally {
        await client.query(`DROP TABLESPACE ${space}`);
      }
    });

  native("CLUSTER leaves the clustering indexes replay leaves", () => compareRuns(clusterRuns));

  native("REINDEX (TABLESPACE) leaves the index tablespaces replay leaves", () =>
    compareRuns(reindexRuns),
  );

  native("replay refuses CLUSTER and REINDEX as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      await client.query(indexedTables);
      for (const [sql, state, diagnostic] of indexRefusals) {
        const message = diagnostic.slice(diagnostic.lastIndexOf(": ") + 2);
        await assert.rejects(client.query(sql), { code: state, message }, sql);
      }
      for (const sql of indexAccepted) {
        await client.query(sql);
      }
      for (const [sql, what] of blockedRuns) {
        await client.query("BEGIN");
        await assert.rejects(
          client.query(sql),
          { code: "25001", message: `${what} cannot run inside a transaction block` },
          sql,
        );
        await client.query("ROLLBACK");
      }
      for (const sql of beforeBlock) {
        await client.query("BEGIN");
        const message = await refusal(client, sql);
        await client.query("ROLLBACK");
        const [diagnostic] = replayed(`${indexedTables}; BEGIN; ${sql}; COMMIT;`);
        assert.ok(message !== undefined && diagnostic!.endsWith(message), sql);
      }
    }),
  );

  native("the locks of CLUSTER and REINDEX are those replay costs", () =>
    server.withDatabase(async (client) => {
      await client.query(indexedTables);
      for (const sql of lockRuns) {
        await client.query("BEGIN");
        await client.query(sql);
        // CLUSTER's cost names its tables, not the indexes it rebuilds with them.
        const kinds = sql.startsWith("CLUSTER") ? ["r", "m"] : ["r", "m", "i"];
        const { rows } = await client.query<{ mode: string; name: string }>(
          `SELECT c.relname AS name, max(l.mode) FILTER (WHERE l.mode = 'AccessExclusiveLock') AS mode
           FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
           WHERE l.pid = pg_backend_pid() AND c.relnamespace = 'public'::regnamespace
             AND c.relkind::text = ANY($1) AND l.mode IN ('ShareLock', 'AccessExclusiveLock')
           GROUP BY c.relname`,
          [kinds],
        );
        await client.query("ROLLBACK");
        const held = rows.map(({ mode, name }) => `${name}:${mode ?? "ShareLock"}`).toSorted();
        assert.deepEqual(costedLocks(sql), held, sql);
      }
    }),
  );

  native("the parse refusals of maintenance commands are PostgreSQL's", () =>
    server.withDatabase(async (client) => {
      await setup(client);
      for (const [sql, message] of optionRefusals) {
        assert.equal(await refusal(client, sql), message, sql);
      }
      for (const sql of syntaxRefusals) {
        assert.match((await refusal(client, sql)) ?? "", /^syntax error/, sql);
      }
    }),
  );

  native("a maintenance option written twice takes the last value", () =>
    server.withDatabase(async (client) => {
      await setup(client);
      let notices = 0;
      client.on("notice", () => (notices += 1));
      assert.equal(await refusal(client, "VACUUM (PARALLEL 2, FULL, FULL false) t"), undefined);
      assert.equal(
        await refusal(client, "VACUUM (FULL false, FULL, PARALLEL 2) t"),
        "VACUUM FULL cannot be performed in parallel",
      );
      for (const sql of ["ANALYZE (V) t", "CLUSTER (V) t USING i"]) {
        notices = 0;
        await client.query(sql.replace("V", "VERBOSE, VERBOSE false"));
        assert.equal(notices, 0, sql);
        await client.query(sql.replace("V", "VERBOSE false, VERBOSE"));
        assert.ok(notices > 0, sql);
      }
      assert.equal(
        await refusal(client, "REINDEX (TABLESPACE pg_global, TABLESPACE pg_default) TABLE t"),
        undefined,
      );
      assert.equal(
        await refusal(client, "REINDEX (TABLESPACE pg_default, TABLESPACE pg_global) TABLE t"),
        "only shared relations can be placed in pg_global tablespace",
      );
    }),
  );

  native("a read-only transaction accepts maintenance and session commands", () =>
    server.withDatabase(async (client) => {
      await setup(client);
      await client.query("SET default_transaction_read_only = on");
      for (const sql of [
        "VACUUM t",
        "ANALYZE t",
        "CLUSTER t USING i",
        "CLUSTER",
        "REINDEX TABLE t",
        "REINDEX TABLE CONCURRENTLY t",
        "REINDEX (TABLESPACE pg_default) TABLE t",
        "CHECKPOINT",
        "DISCARD ALL",
        "SET default_transaction_read_only = on",
        "DISCARD TEMP",
        "DISCARD PLANS",
        "DISCARD SEQUENCES",
        "LOAD 'auto_explain'",
        "LISTEN c",
        "NOTIFY c",
        "UNLISTEN *",
      ]) {
        assert.equal(await refusal(client, sql), undefined, sql);
      }
    }),
  );

  const table = "CREATE TABLE t (a integer, b text)";

  native("replay refuses the options of VACUUM and ANALYZE as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      await client.query(table);
      for (const [sql, message] of vacuumOptionRefusals) {
        const state = message.startsWith("BUFFER_USAGE_LIMIT option")
          ? "22023"
          : message.startsWith("parallel workers")
            ? "42601"
            : "0A000";
        await assert.rejects(client.query(sql), { code: state, message }, sql);
        assert.deepEqual(replayed(`${table}; ${sql};`), [message], sql);
      }
      for (const sql of acceptedOptions) {
        await client.query(sql);
      }
    }),
  );

  native("replay refuses the names of VACUUM and ANALYZE as PostgreSQL does", () =>
    server.withDatabase(async (client) => {
      await client.query(table);
      for (const [sql, state, diagnostic] of nameRefusals) {
        // Replay words the refusal after the statement it names.
        const message = diagnostic.slice(diagnostic.lastIndexOf(": ") + 2);
        await assert.rejects(client.query(sql), { code: state, message }, sql);
      }
    }),
  );

  native("VACUUM and ANALYZE accept the relations they skip", () =>
    server.withDatabase(async (client) => {
      await client.query(skipped.setup);
      for (const sql of skipped.statements) {
        await client.query(sql);
      }
    }),
  );

  native("VACUUM is refused in a transaction block, and ANALYZE and CHECKPOINT run", () =>
    server.withDatabase(async (client) => {
      await client.query(table);
      for (const [sql, message] of [
        ["VACUUM", "VACUUM cannot run inside a transaction block"],
        ["VACUUM nope", "VACUUM cannot run inside a transaction block"],
        ["VACUUM (FULL, PARALLEL 2) t", "VACUUM FULL cannot be performed in parallel"],
      ] as const) {
        await client.query("BEGIN");
        await assert.rejects(client.query(sql), { message }, sql);
        await client.query("ROLLBACK");
        assert.deepEqual(replayed(`${table}; BEGIN; ${sql}; COMMIT;`), [message], sql);
      }
      for (const sql of ["BEGIN", "ANALYZE t", "CHECKPOINT", "COMMIT", "VACUUM t", "ANALYZE t"]) {
        await client.query(sql);
      }
    }),
  );

  native("the costs of VACUUM FULL name the relations PostgreSQL rewrites", () =>
    server.withDatabase(async (client) => {
      await client.query(costTables);
      for (const [sql, rewritten] of rewriteCases) {
        const before = await files(client);
        await client.query(sql);
        const changed = [...(await files(client))]
          .filter(([name, node]) => before.get(name) !== node)
          .map(([name]) => name)
          .toSorted();
        assert.deepEqual(changed, rewritten, sql);
        assert.deepEqual(costed(sql), rewritten, sql);
      }
    }),
  );
};
