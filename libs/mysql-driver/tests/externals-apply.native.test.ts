// MYF-03 N1: native acceptance definitions for the driver apply/resumption external checks
// (ADR 0038 Decisions 2 and 3, adapted to MySQL), against a real MySQL server and the real
// executor. Raw SQL sets up and changes only the external auth tables; managed models and
// migrations are supplied directly (real CLI generation is the separate N2 task).
//
// Run convention: like native.test.ts, these checks skip with the server's reason under
// `UNCUTSQL_MYSQL=off`; `node --test` runs each file in its own process, so this file starts one
// server per process. It is a deliberate second native file (parent-authorized): parent executes
// the approved native files serially. DO NOT run it in pure CI loops.
//
// Measurement (parent records it; NO latency or row threshold is asserted anywhere): every run
// wraps the real connection through the internal ConnectionOpener seam and records each exact
// broad INFORMATION_SCHEMA.TABLES read (the no-WHERE candidate query) with its visible row count
// and elapsed ms. Each test emits one `t.diagnostic` JSON document:
//   {"scenario": string, "runs": [{"run": string, "broadReads": number,
//     "reads": [{"rows": number, "ms": number}]}], "totalBroadReads": number}
// The pure N+2/up/no-op/down count pins of apply-externals.test.ts remain the controls; the
// counts asserted below are the same control flow observed natively, not new thresholds.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Effect } from "effect";
import type { Connection } from "mysql2/promise";

import { migrationSource } from "@uncutsql/conformance";
import { diffDatabases } from "@uncutsql/core";
import type { DatabaseSchema, MigrationCheckpoint, MigrationSource } from "@uncutsql/core";
import { dialect, toDatabaseSchema } from "@uncutsql/mysql";
import { nativeServer } from "@uncutsql/mysql/native-testing";

import { ConnectionOpener } from "../src/connection-opener.ts";
import { openConnection } from "../src/connection.ts";
import type { MysqlConnection, MysqlSessionSettings, MysqlTarget } from "../src/connection.ts";
import { MysqlExecutionError } from "../src/error.ts";
import { mysqlExternalCatalogQueries } from "../src/externals.ts";
import { StatementHook } from "../src/hook.ts";
import type { StatementEvent } from "../src/hook.ts";
import { applyMigrations, rollbackMigration } from "../src/index.ts";

const server = nativeServer();

/** A check against the native server, skipped with its reason under `UNCUTSQL_MYSQL=off`. */
const native = (name: string, body: (t: TestContext) => Promise<void>): void => {
  test(name, { skip: server.skip }, body);
};

const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (statements) => toDatabaseSchema(statements)));

class VerifyError extends Error {}

/** A verifier with the CLI's shape: any structural difference fails with the stage. */
const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(new VerifyError(`Database schema differs (${stage}): ${diff.changes.length}`))
      : Effect.void,
  );

type Rows = Record<string, unknown>[];

const rowsOf = async (client: Connection, sql: string): Promise<Rows> =>
  (await client.query(sql))[0] as Rows;

const historyRows = (client: Connection) =>
  rowsOf(
    client,
    "SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version, applied_at FROM __uncutsql_migrations ORDER BY id",
  );

// `updated_at` is DATETIME(6); mysql2's default Date parsing keeps only 3 fractional digits, so
// distinct microsecond values could compare equal. DATE_FORMAT with %f selects the exact
// six-digit text, and the complete-row comparison below then covers every digit.
const progressRows = (client: Connection) =>
  rowsOf(
    client,
    "SELECT id, sha256, direction, statements_done, statements_total, database_json, catalog_json, last_error, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s.%f') AS updated_at FROM __uncutsql_progress",
  );

/** Whether `name` exists in the connection database (the history/progress tables live there). */
const tableExists = async (client: Connection, name: string) =>
  (
    await rowsOf(
      client,
      `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${name}'`,
    )
  )[0]!["n"] === 1;

/** Whether `name` exists in schema `schema` (managed tables live in `app`, not the connection db). */
const tableInSchema = async (client: Connection, schema: string, name: string) =>
  (
    await rowsOf(
      client,
      `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = '${schema}' AND TABLE_NAME = '${name}'`,
    )
  )[0]!["n"] === 1;

const schemaExists = async (client: Connection, name: string) =>
  (
    await rowsOf(
      client,
      `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = '${name}'`,
    )
  )[0]!["n"] === 1;

/** Runs `body` with a harness client on a fresh database and that database's driver target. */
const withTarget = <A>(body: (client: Connection, target: string) => Promise<A>): Promise<A> =>
  server.withDatabase(async (client) => {
    const [row] = await rowsOf(client, "SELECT DATABASE() AS db");
    return body(client, await server.target(String(row!["db"])));
  });

// ---------------------------------------------------------------------------
// The broad-read measurement recorder (no thresholds; parent records the diagnostics).

/** The exact no-WHERE candidate read, imported so the match never drifts from the driver. */
const BROAD_TABLES_READ = mysqlExternalCatalogQueries.tables();

interface BroadRead {
  readonly ms: number;
  readonly rows: number;
}

interface RunRecord {
  readonly broadReads: number;
  readonly reads: readonly BroadRead[];
  readonly run: string;
}

/**
 * One run's recorder: provides a ConnectionOpener that wraps the REAL connection and records
 * every exact broad TABLES read with its visible row count and elapsed milliseconds. Anything
 * else delegates untouched, so the executor under test is the real one. An optional `observer`
 * runs after every successful statement, which lets a test react to exact driver statements
 * (for example the history COMMIT) at the moment they complete.
 */
const recorder = (scenario: string, run: string, observer?: (sql: string) => Promise<void>) => {
  const reads: BroadRead[] = [];
  const opener = (target: MysqlTarget, settings?: MysqlSessionSettings) =>
    Effect.map(openConnection(target, settings), (connection): MysqlConnection => {
      return {
        close: () => connection.close(),
        destroy: () => connection.destroy(),
        query: async (sql: string) => {
          const broad = sql === BROAD_TABLES_READ;
          const started = broad ? performance.now() : 0;
          const rows = await connection.query(sql);
          if (broad) {
            reads.push({
              ms: Math.round((performance.now() - started) * 1000) / 1000,
              rows: rows.length,
            });
          }
          await observer?.(sql);
          return rows;
        },
      };
    });
  const record: RunRecord = { broadReads: 0, reads, run };
  return {
    opener,
    record: (): RunRecord => ({ ...record, broadReads: reads.length }),
    scenario,
  };
};

type Recorder = ReturnType<typeof recorder>;

const applyRecorded = (
  rec: Recorder,
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  start?: MigrationCheckpoint,
) =>
  Effect.runPromise(
    applyMigrations(target, files, desired, verify, start).pipe(
      Effect.provideService(ConnectionOpener, rec.opener),
    ),
  );

const applyRecordedFailure = async (
  rec: Recorder,
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  start?: MigrationCheckpoint,
): Promise<MysqlExecutionError> => {
  const error = await Effect.runPromise(
    Effect.flip(
      applyMigrations(target, files, desired, verify, start).pipe(
        Effect.provideService(ConnectionOpener, rec.opener),
      ),
    ),
  );
  assert.ok(error instanceof MysqlExecutionError, String(error));
  return error;
};

const rollbackRecordedFailure = async (
  rec: Recorder,
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  start: MigrationCheckpoint,
): Promise<MysqlExecutionError> => {
  const error = await Effect.runPromise(
    Effect.flip(
      rollbackMigration(target, files, desired, verify, start).pipe(
        Effect.provideService(ConnectionOpener, rec.opener),
      ),
    ),
  );
  assert.ok(error instanceof MysqlExecutionError, String(error));
  return error;
};

/** Emits the scenario's measurement document for parent to record. */
const emitDiagnostic = (t: TestContext, scenario: string, runs: readonly RunRecord[]): void => {
  t.diagnostic(
    JSON.stringify({
      runs,
      scenario,
      totalBroadReads: runs.reduce((total, run) => total + run.broadReads, 0),
    }),
  );
};

// ---------------------------------------------------------------------------
// Shared fixtures. The external auth table carries a declared charset/collation pair so the
// decided "compare if declared" rule is exercised natively in both directions.

const AUTH = "n1_auth";

/** The declared external, with its canonical pair on `code`. */
const declaredExternal = (extra = ""): string =>
  `DECLARE EXTERNAL TABLE ${AUTH}.p (id INT NOT NULL, code VARCHAR(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, PRIMARY KEY (id)${extra})`;

/** Raw setup of a live auth table matching the declaration exactly. */
const createMatchingAuth = async (client: Connection): Promise<void> => {
  await client.query(`CREATE DATABASE ${AUTH}`);
  await client.query(
    `CREATE TABLE ${AUTH}.p (id INT NOT NULL, code VARCHAR(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB`,
  );
};

/** Changes the live pair to latin1/latin1_swedish_ci (the turn-2 false-accept shape). */
const breakPair = (client: Connection) =>
  client.query(
    `ALTER TABLE ${AUTH}.p MODIFY code VARCHAR(8) CHARACTER SET latin1 COLLATE latin1_swedish_ci NOT NULL`,
  );

/** Restores the live pair to the declared utf8mb4/utf8mb4_bin. */
const restorePair = (client: Connection) =>
  client.query(
    `ALTER TABLE ${AUTH}.p MODIFY code VARCHAR(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL`,
  );

/** The pair-aware mismatch text the checker produces for the broken pair. */
const PAIR_MISMATCH = `is latin1/latin1_swedish_ci, declared utf8mb4/utf8mb4_bin`;

/**
 * Asserts a recorded history/progress snapshot carries no external declaration and no auth
 * namespace or table shape. A managed foreign key REFERENCING the auth table is allowed and
 * checked separately by the caller.
 */
const assertNoExternalShapes = (json: string, label: string): void => {
  const snapshot = JSON.parse(json) as {
    externals?: unknown;
    namespaces?: { name: string }[];
    tables?: { identity?: { schema?: string } }[];
    views?: { identity?: { schema?: string } }[];
  };
  assert.ok(!("externals" in snapshot), `${label}: snapshot carries no externals declaration`);
  for (const namespace of snapshot.namespaces ?? []) {
    assert.notEqual(namespace.name, AUTH, `${label}: no auth namespace`);
  }
  for (const table of [...(snapshot.tables ?? []), ...(snapshot.views ?? [])]) {
    assert.notEqual(table.identity?.schema, AUTH, `${label}: no auth table shape`);
  }
};

// ---------------------------------------------------------------------------
// Scenario 1: a fresh up mismatch in a MIDDLE migration attributes exactly and writes nothing.

native(
  "N1-1: a fresh up mismatch in a middle migration attributes exactly and writes nothing",
  async (t) => {
    const scenario = "N1-1-fresh-up-middle-mismatch";
    const runs: RunRecord[] = [];
    await withTarget(async (client, target) => {
      await client.query(`CREATE DATABASE ${AUTH}`);
      // The live pair is latin1/latin1_swedish_ci; the declaration carries utf8mb4/utf8mb4_bin.
      await client.query(
        `CREATE TABLE ${AUTH}.p (id INT NOT NULL, code VARCHAR(8) CHARACTER SET latin1 COLLATE latin1_swedish_ci NOT NULL, PRIMARY KEY (id)) ENGINE=InnoDB`,
      );
      await client.query(`CREATE TABLE ${AUTH}.q (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB`);

      // Migration 2 relies on everything (absent externals); 1 and 3 rely on nothing ({}), so the
      // mismatch attributes to migration 2 exactly — the middle of the range.
      const m1 = migrationSource({
        down: "DROP TABLE app.first",
        externals: {},
        id: 1,
        up: "CREATE DATABASE app;\nCREATE TABLE app.first (a INT NOT NULL)",
      });
      const m2 = migrationSource({
        down: "DROP TABLE app.second",
        id: 2,
        up: "CREATE TABLE app.second (p INT NOT NULL)",
      });
      const m3 = migrationSource({
        down: "DROP TABLE app.third",
        externals: {},
        id: 3,
        up: "CREATE TABLE app.third (c INT NOT NULL)",
      });
      const desired = modelOf(`
      CREATE DATABASE app;
      CREATE TABLE app.first (a INT NOT NULL);
      CREATE TABLE app.second (p INT NOT NULL);
      CREATE TABLE app.third (c INT NOT NULL);
      ${declaredExternal()};
      DECLARE EXTERNAL TABLE ${AUTH}.q (id INT NOT NULL, PRIMARY KEY (id));
    `);

      const rec = recorder(scenario, "fresh-up");
      const error = await applyRecordedFailure(rec, target, [m1, m2, m3], desired);
      runs.push(rec.record());

      // Fresh range header, pair-aware mismatch, exact middle attribution and reliance window.
      assert.match(
        error.message,
        /External objects are not compatible with the migrations to apply; nothing was applied:/,
      );
      assert.ok(
        error.message.includes(
          `table ${AUTH}.p column code ${PAIR_MISMATCH}: needed by migration 2`,
        ),
        error.message,
      );
      assert.ok(!error.message.includes("needed by migrations"), error.message);
      assert.ok(error.message.includes("Migrations relying on each external"), error.message);
      assert.ok(error.message.includes(`table ${AUTH}.p: 2`), error.message);
      // The fresh preflight's error carries the first pending migration as its current id; the
      // per-mismatch attribution above is the report's (ADR 0038 Decision 2).
      assert.equal(error.migrationId, 1);
      assert.deepEqual(error.appliedIds, []);

      // No managed DDL, no history or progress table: the preflight failed before any write.
      assert.equal(await schemaExists(client, "app"), false, "no managed database was created");
      assert.equal(await tableExists(client, "__uncutsql_migrations"), false);
      assert.equal(await tableExists(client, "__uncutsql_progress"), false);

      // One broad read: the locked preflight, which fails before any repeat or statement.
      // Row counts stay diagnostic JSON only; no row or latency threshold is asserted.
      assert.equal(rec.record().broadReads, 1);
    });
    emitDiagnostic(t, scenario, runs);
  },
);

// ---------------------------------------------------------------------------
// Scenario 2: repeat up — a relied-on external changed after migration 1 commits stops
// migration 2 before any of its statements, with truthful non-fresh wording.

native(
  "N1-2: a relied-on external changed after migration 1 commits stops migration 2 truthfully",
  async (t) => {
    const scenario = "N1-2-repeat-up-external-changed-post-commit";
    const runs: RunRecord[] = [];
    await withTarget(async (client, target) => {
      await createMatchingAuth(client);

      const m1 = migrationSource({
        down: "DROP TABLE app.first",
        externals: {},
        id: 1,
        up: "CREATE DATABASE app;\nCREATE TABLE app.first (a INT NOT NULL)",
      });
      const m2 = migrationSource({
        down: "DROP TABLE app.second",
        id: 2,
        up: "CREATE TABLE app.second (p INT NOT NULL)",
      });
      const desired = modelOf(`
      CREATE DATABASE app;
      CREATE TABLE app.first (a INT NOT NULL);
      CREATE TABLE app.second (p INT NOT NULL);
      ${declaredExternal()};
    `);

      // The change happens only after migration 1's history transaction has COMMITTED.
      // finishMigration runs START TRANSACTION, INSERT INTO `__uncutsql_migrations` …, DELETE of
      // the progress row, COMMIT in one transaction (history.ts). The exactly-once query observer
      // around the real ConnectionOpener recognizes that COMMIT — gated on having seen the history
      // INSERT, so the progress transactions' COMMITs never trigger it — and only then reads the
      // committed history through the harness client and changes the external. A statement hook
      // could not prove this ordering: its after-event runs before the driver's inspection,
      // progress update, verification and finishMigration.
      let historyInsertSeen = false;
      let altered = false;
      let historyIdsAtAlteration: unknown[] | undefined;
      const observer = async (sql: string): Promise<void> => {
        if (altered) {
          return;
        }
        if (sql.startsWith("INSERT INTO `__uncutsql_migrations`")) {
          historyInsertSeen = true;
          return;
        }
        if (sql === "COMMIT" && historyInsertSeen) {
          historyInsertSeen = false;
          // The COMMIT has completed: migration 1's history row is durable and visible to other
          // connections. Read it through the harness client and assert the commit BEFORE any
          // external mutation, so a wrong transaction fails before the external is touched.
          historyIdsAtAlteration = (await historyRows(client)).map((row) => row["id"]);
          assert.deepEqual(
            historyIdsAtAlteration,
            [1],
            "migration 1's history row must be committed at the alteration point",
          );
          altered = true;
          await breakPair(client);
        }
      };

      const rec = recorder(scenario, "up-with-post-commit-change", observer);
      const error = await applyRecordedFailure(rec, target, [m1, m2], desired);
      runs.push(rec.record());
      assert.ok(altered, "the observer changed the external after migration 1's history COMMIT");
      assert.deepEqual(
        historyIdsAtAlteration,
        [1],
        "migration 1's history row was already committed at the alteration point",
      );

      // Truthful non-fresh wording: migration 1 committed, migration 2 ran no statement.
      assert.ok(
        error.message.includes(
          "External objects are not compatible with migration 2; no further statement was run:",
        ),
        error.message,
      );
      assert.ok(!error.message.includes("nothing was applied"), error.message);
      assert.ok(
        error.message.includes(
          `table ${AUTH}.p column code ${PAIR_MISMATCH}: needed by migration 2`,
        ),
        error.message,
      );
      assert.ok(
        error.message.includes("Migration 1 was committed before this failure."),
        error.message,
      );
      assert.equal(error.migrationId, 2);
      assert.deepEqual(error.appliedIds, [1], "migration 1's commit is preserved in the error");

      // History remains at migration 1; migration 2 ran no statement; migration 1's DDL stands.
      assert.deepEqual(
        (await historyRows(client)).map((row) => row["id"]),
        [1],
      );
      assert.equal(await tableInSchema(client, "app", "first"), true);
      assert.equal(
        await tableInSchema(client, "app", "second"),
        false,
        "migration 2 ran no statement",
      );
      assert.deepEqual(
        await progressRows(client),
        [],
        "no progress row was written for migration 2",
      );

      // Three broad reads: fresh preflight + the repeat before migration 1 + the repeat before
      // migration 2 that fails. The run stops before migration 2's statements and the final recheck.
      assert.equal(rec.record().broadReads, 3);
    });
    emitDiagnostic(t, scenario, runs);
  },
);

// ---------------------------------------------------------------------------
// Scenario 3: down — a changed relied-on external stops the rollback before further SQL, with
// down-script attribution.

native("N1-3: a changed relied-on external stops the rollback before further SQL", async (t) => {
  const scenario = "N1-3-down-external-changed";
  const runs: RunRecord[] = [];
  await withTarget(async (client, target) => {
    await createMatchingAuth(client);

    const desired = modelOf(`
      CREATE DATABASE app;
      CREATE TABLE app.first (a INT NOT NULL);
      ${declaredExternal()};
    `);
    const declared = desired.externals;
    assert.ok(declared !== undefined, "the desired model declares the external");
    const m1 = migrationSource({
      down: "DROP TABLE app.first",
      downExternals: declared,
      id: 1,
      up: "CREATE DATABASE app;\nCREATE TABLE app.first (a INT NOT NULL)",
    });

    const upRec = recorder(scenario, "up-seed");
    assert.deepEqual(await applyRecorded(upRec, target, [m1], desired), {
      appliedIds: [1],
      lastAppliedId: 1,
    });
    runs.push(upRec.record());
    assert.equal(upRec.record().broadReads, 3, "N=1 control: preflight + repeat + final recheck");

    await breakPair(client);

    // The post-rollback desired still declares the external; the rollback relies on the tip's
    // down.externals.
    const afterRollback = modelOf(`${declaredExternal()};`);
    const downRec = recorder(scenario, "down-refused");
    const error = await rollbackRecordedFailure(downRec, target, [m1], afterRollback, {
      id: 1,
      sha256: m1.sha256,
    });
    runs.push(downRec.record());

    // Down-script attribution with truthful non-fresh wording.
    assert.ok(
      error.message.includes(
        "External objects are not compatible with the rollback of migration 1; no further statement was run:",
      ),
      error.message,
    );
    assert.ok(!error.message.includes("nothing was rolled back"), error.message);
    assert.ok(
      error.message.includes(`${PAIR_MISMATCH}: needed by the down script of migration 1`),
      error.message,
    );
    assert.equal(error.migrationId, 1);
    assert.deepEqual(error.appliedIds, []);

    // The rollback ran no SQL: the managed table and the history row are untouched.
    assert.equal(await tableInSchema(client, "app", "first"), true, "the DROP never ran");
    assert.deepEqual(
      (await historyRows(client)).map((row) => row["id"]),
      [1],
    );
    assert.deepEqual(await progressRows(client), []);

    // One broad read: the down preflight fails before the per-migration repeat (a successful
    // down reads twice — the pure control pin).
    assert.equal(downRec.record().broadReads, 1);
  });
  emitDiagnostic(t, scenario, runs);
});

// ---------------------------------------------------------------------------
// Scenario 4: resumption — interrupt after an early statement, change the external, refuse with
// non-fresh wording and unchanged progress/IDs/DDL; restore and prove exactly-once resumption.

native(
  "N1-4: resumption refuses a changed external, then resumes each remaining statement exactly once",
  async (t) => {
    const scenario = "N1-4-resumption";
    const runs: RunRecord[] = [];
    await withTarget(async (client, target) => {
      await createMatchingAuth(client);

      const m1 = migrationSource({
        down: "DROP TABLE app.second;\nDROP TABLE app.first",
        id: 1,
        up: "CREATE DATABASE app;\nCREATE TABLE app.first (a INT NOT NULL);\nCREATE TABLE app.second (b INT NOT NULL)",
      });
      const desired = modelOf(`
      CREATE DATABASE app;
      CREATE TABLE app.first (a INT NOT NULL);
      CREATE TABLE app.second (b INT NOT NULL);
      ${declaredExternal()};
    `);

      // Run 1: the hook ends the connection before statement 3, after capturing the progress row.
      let capturedProgress: Rows[number] | undefined;
      const stopHook = async (event: StatementEvent): Promise<boolean> => {
        if (event.migrationId === 1 && event.point === "before" && event.statement === 3) {
          [capturedProgress] = await progressRows(client);
          return true;
        }
        return false;
      };
      const run1 = recorder(scenario, "run1-interrupted");
      const stopped = await Effect.runPromise(
        Effect.flip(
          applyMigrations(target, [m1], desired, verify).pipe(
            Effect.provideService(StatementHook, stopHook),
            Effect.provideService(ConnectionOpener, run1.opener),
          ),
        ),
      );
      assert.ok(stopped instanceof MysqlExecutionError, String(stopped));
      runs.push(run1.record());
      assert.match(stopped.message, /^Migration 1 stopped at statement 3 of 3 \(/);
      assert.equal(run1.record().broadReads, 2, "fresh preflight + the repeat before migration 1");

      // Statements 1–2 committed; statement 3 did not run; the progress row holds statements 1–2.
      assert.equal(await tableInSchema(client, "app", "first"), true);
      assert.equal(await tableInSchema(client, "app", "second"), false);
      assert.deepEqual(
        (await historyRows(client)).map((row) => row["id"]),
        [],
      );
      const before = (await progressRows(client))[0]!;
      assert.deepEqual(
        [before["id"], before["direction"], before["statements_done"], before["statements_total"]],
        [1, "up", 2, 3],
      );
      // The captured progress JSON carries no external declaration or auth shape.
      assert.ok(capturedProgress !== undefined);
      assertNoExternalShapes(String(capturedProgress["database_json"]), "progress database_json");
      assert.ok(!String(capturedProgress["catalog_json"]).includes(AUTH), "progress catalog_json");

      // Run 2: the external changed; the resumption refuses before any further statement.
      await breakPair(client);
      const run2 = recorder(scenario, "run2-refused");
      const refused = await applyRecordedFailure(run2, target, [m1], desired);
      runs.push(run2.record());
      assert.ok(
        refused.message.includes(
          "External objects are not compatible with migration 1; no further statement was run:",
        ),
        refused.message,
      );
      assert.ok(!refused.message.includes("nothing was applied"), refused.message);
      assert.equal(refused.migrationId, 1);
      assert.deepEqual(refused.appliedIds, []);
      assert.equal(run2.record().broadReads, 1, "the preflight-position repeat fails");

      // Progress, committed IDs and DDL are unchanged by the refusal: the COMPLETE progress row —
      // every selected column including sha256, direction, statements_total, both JSON columns,
      // last_error and updated_at as exact six-digit text — is compared, because the refusal
      // writes no progress at all.
      const after = (await progressRows(client))[0]!;
      assert.deepEqual(
        after,
        before,
        "the external refusal leaves the complete progress row untouched",
      );
      assert.deepEqual(
        (await historyRows(client)).map((row) => row["id"]),
        [],
      );
      assert.equal(await tableInSchema(client, "app", "first"), true);
      assert.equal(await tableInSchema(client, "app", "second"), false);

      // Run 3: compatibility restored; the remaining statement executes exactly once.
      await restorePair(client);
      const events: StatementEvent[] = [];
      const recordHook = async (event: StatementEvent): Promise<boolean> => {
        events.push(event);
        return false;
      };
      const run3 = recorder(scenario, "run3-resumed");
      const result = await Effect.runPromise(
        applyMigrations(target, [m1], desired, verify).pipe(
          Effect.provideService(StatementHook, recordHook),
          Effect.provideService(ConnectionOpener, run3.opener),
        ),
      );
      runs.push(run3.record());
      assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });

      // Exactly-once: statement 3 ran once; statements 1–2 were not re-executed.
      assert.deepEqual(
        events.map((event) => [event.migrationId, event.point, event.statement]),
        [
          [1, "before", 3],
          [1, "after", 3],
        ],
      );
      assert.equal(await tableInSchema(client, "app", "second"), true);
      assert.deepEqual(await progressRows(client), [], "progress clears after the commit");
      assert.deepEqual(
        (await historyRows(client)).map((row) => row["id"]),
        [1],
      );

      // Three broad reads: the preflight-position repeat + the per-migration repeat of the
      // resumption + the final no-op recheck.
      assert.equal(run3.record().broadReads, 3);
    });
    emitDiagnostic(t, scenario, runs);
  },
);

// ---------------------------------------------------------------------------
// Scenario 5: no-op apply rechecks the desired externals, unrelated live objects are ignored,
// and history/progress JSON and fingerprints carry no external declarations or auth shapes
// while a managed foreign key referencing the auth table is allowed.

native(
  "N1-5: a no-op apply rechecks desired externals and keeps auth shapes out of managed state",
  async (t) => {
    const scenario = "N1-5-noop-recheck-and-hygiene";
    const runs: RunRecord[] = [];
    await withTarget(async (client, target) => {
      await createMatchingAuth(client);

      // The managed table carries a foreign key REFERENCING the external auth table; the external
      // is declared before the CREATE TABLE that references it, as the grammar requires.
      const m1 = migrationSource({
        down: "DROP TABLE app.child",
        id: 1,
        up: `CREATE DATABASE app;\nCREATE TABLE app.child (aid INT NOT NULL, CONSTRAINT fk_auth FOREIGN KEY (aid) REFERENCES ${AUTH}.p (id))`,
      });
      const desired = modelOf(`
      CREATE DATABASE app;
      ${declaredExternal()};
      CREATE TABLE app.child (aid INT NOT NULL, CONSTRAINT fk_auth FOREIGN KEY (aid) REFERENCES ${AUTH}.p (id));
    `);

      // Run 1: apply with a hook capturing the mid-run progress row.
      let capturedProgress: Rows[number] | undefined;
      const captureHook = async (event: StatementEvent): Promise<boolean> => {
        if (event.migrationId === 1 && event.point === "before" && event.statement === 2) {
          [capturedProgress] = await progressRows(client);
        }
        return false;
      };
      const run1 = recorder(scenario, "run1-apply");
      const applied = await Effect.runPromise(
        applyMigrations(target, [m1], desired, verify).pipe(
          Effect.provideService(StatementHook, captureHook),
          Effect.provideService(ConnectionOpener, run1.opener),
        ),
      );
      runs.push(run1.record());
      assert.deepEqual(applied, { appliedIds: [1], lastAppliedId: 1 });
      assert.equal(run1.record().broadReads, 3, "N=1 control: preflight + repeat + final recheck");

      // The managed foreign key to the auth table applied and verified.
      assert.equal(await tableInSchema(client, "app", "child"), true);

      // History JSON: no external declaration, no auth namespace/table shape; the managed foreign
      // key referencing auth is present and allowed.
      const [history] = await historyRows(client);
      assert.ok(history !== undefined);
      assertNoExternalShapes(String(history["database_json"]), "history database_json");
      const snapshot = JSON.parse(String(history["database_json"])) as {
        namespaces?: { name: string }[];
        tables?: {
          constraints?: { kind: string; properties: Record<string, unknown> }[];
          identity?: { schema?: string };
        }[];
      };
      assert.deepEqual(
        (snapshot.namespaces ?? []).map((namespace) => namespace.name),
        ["app"],
      );
      const child = (snapshot.tables ?? []).find((table) => table.identity?.schema === "app");
      const foreignKey = child?.constraints?.find((constraint) => constraint.kind === "ForeignKey");
      assert.equal(foreignKey?.properties["database"], AUTH, "the managed FK reference is allowed");
      assert.ok(
        !String(history["catalog_json"]).includes(AUTH),
        "history catalog_json fingerprint",
      );

      // The captured progress JSON likewise carries no external shapes.
      assert.ok(capturedProgress !== undefined);
      assertNoExternalShapes(String(capturedProgress["database_json"]), "progress database_json");
      assert.ok(!String(capturedProgress["catalog_json"]).includes(AUTH), "progress catalog_json");

      // Unrelated live objects: another auth table and an extra nullable column on p. The checker
      // ignores both (extra live columns and undeclared tables are not declaration mismatches).
      await client.query(`CREATE TABLE ${AUTH}.unrelated (x INT NOT NULL) ENGINE=InnoDB`);
      await client.query(`ALTER TABLE ${AUTH}.p ADD COLUMN note VARCHAR(10) NULL`);

      // Run 2: a no-op apply rechecks the desired externals and succeeds over the unrelated objects.
      const run2 = recorder(scenario, "run2-noop");
      assert.deepEqual(await applyRecorded(run2, target, [m1], desired), {
        appliedIds: [],
        lastAppliedId: 1,
      });
      runs.push(run2.record());
      assert.equal(run2.record().broadReads, 1, "N=0 control: the no-op recheck only");
      assert.deepEqual(
        (await historyRows(client)).map((row) => row["id"]),
        [1],
        "no new history",
      );

      // Run 3: the same no-op apply with a broken pair fails — the recheck is not vacuous — with
      // the desired-model attribution and no migration reliance.
      await breakPair(client);
      const run3 = recorder(scenario, "run3-noop-refused");
      const refused = await applyRecordedFailure(run3, target, [m1], desired);
      runs.push(run3.record());
      assert.ok(
        refused.message.includes(
          "External objects are not compatible with the desired model; no further statement was run:",
        ),
        refused.message,
      );
      assert.ok(
        refused.message.includes(
          `${PAIR_MISMATCH}: declared in the lock; no migration to apply relies on it`,
        ),
        refused.message,
      );
      assert.deepEqual(refused.appliedIds, []);
      assert.equal(run3.record().broadReads, 1);
      assert.deepEqual(
        (await historyRows(client)).map((row) => row["id"]),
        [1],
        "history intact",
      );
      assert.equal(await tableInSchema(client, "app", "child"), true, "no DDL ran");
    });
    emitDiagnostic(t, scenario, runs);
  },
);
