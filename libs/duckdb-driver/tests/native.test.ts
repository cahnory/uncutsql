// Native checks of the driver against the pinned DuckDB engine (ADR 0014 Decision 7). They use the
// dialect's harness and skip under `UNCUTSQL_DUCKDB=off`.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { Effect, Exit } from "effect";

import { migrationConformance } from "@uncutsql/conformance";
import type { NativeTargets } from "@uncutsql/conformance";
import {
  diffDatabases,
  planDatabaseMigration,
  planDownMigration,
  prepareMigrationDecisions,
  resolveMigrationDecisions,
} from "@uncutsql/core";
import type {
  DatabaseMigration,
  DatabaseSchema,
  MigrationCheckpoint,
  MigrationSource,
} from "@uncutsql/core";
import {
  canonicalDatabaseSchema,
  dialect,
  encodeMigration,
  fromDatabaseSchema,
  lowerMigration,
} from "@uncutsql/duckdb";
import { schemas as conformanceSchemas } from "@uncutsql/duckdb/conformance";
import { nativeEngine, withTarget } from "@uncutsql/duckdb/native-testing";

import { catalogFingerprint } from "../src/catalog.ts";
import {
  instanceOptions,
  openInstance,
  queuedPaths,
  serialize,
  supportedVersion,
  withDatabase,
} from "../src/connection.ts";
import { DuckdbExecutionError } from "../src/error.ts";
import { runMigrations } from "../src/execute.ts";
import type { RunOptions } from "../src/execute.ts";
import { historyDdl } from "../src/history.ts";
import { applyMigrations, executor, rollbackMigration } from "../src/index.ts";
import { inspectDatabase } from "../src/inspect.ts";
import { checkScript } from "../src/script.ts";

const engine = nativeEngine();
const native = (name: string, body: () => Promise<void>): void => {
  test(name, { skip: engine.skip }, body);
};

const bindingsUrl = import.meta.resolve("@duckdb/node-api");

// Opens the file read-write in another process, prints "ready", and closes it after `holdMs`.
const childScript = `const { DuckDBInstance } = await import(process.argv[1]);
const instance = await DuckDBInstance.create(process.argv[2], JSON.parse(process.argv[3]));
console.log("ready");
setTimeout(() => { instance.closeSync(); process.exit(0); }, Number(process.argv[4]));`;

/** Holds `path` from a child process for `holdMs`; resolves once it holds the lock. */
const holdFromChild = async (
  path: string,
  holdMs: number,
): Promise<{ readonly exited: Promise<void>; readonly release: () => Promise<void> }> => {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      childScript,
      bindingsUrl,
      path,
      JSON.stringify(instanceOptions),
      String(holdMs),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk) => String(chunk).includes("ready") && resolve());
    child.on("exit", () => reject(new Error(`the child process did not open ${path}: ${stderr}`)));
  });
  const release = () => {
    child.kill("SIGKILL");
    return exited;
  };
  return { exited, release };
};

const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The whole wait report for `path`, with the engine's lock conflict. */
const waitReport = (path: string) =>
  new RegExp(
    `^Waiting for the DuckDB database ${escaped(path)}: another process holds it \\(DuckDB allows one writing process\\): IO Error: Could not set lock on file [\\s\\S]*\\(PID \\d+\\)`,
  );

/** Records the wait reports of one call. */
const recorder = () => {
  const reports: string[] = [];
  let first!: () => void;
  const reported = new Promise<void>((resolve) => (first = resolve));
  const onLockWait = (message: string) =>
    Effect.sync(() => {
      reports.push(message);
      first();
    });
  return { onLockWait, reported, reports };
};

const settings = (path: string) =>
  Effect.runPromise(
    withDatabase(path, {}, (connection) =>
      Effect.promise(async () => ({
        rows: (
          await connection.runAndReadAll(
            "SELECT name, value FROM duckdb_settings() WHERE name IN ('autoinstall_known_extensions', 'autoload_known_extensions', 'enable_external_access', 'preserve_identifier_case', 'enable_legacy_parser') ORDER BY name",
          )
        ).getRowObjectsJson(),
        version: (await connection.runAndReadAll("SELECT version() AS v")).getRowObjectsJson()[0]?.[
          "v"
        ],
      })),
    ),
  );

native(
  "an opened database has the instance options, no legacy parser and DuckDB v2.0.1",
  async () => {
    await withTarget(async (path) => {
      const observed = await settings(path);
      assert.equal(observed.version, supportedVersion);
      assert.deepEqual(
        observed.rows,
        Object.entries(instanceOptions).map(([name, value]) => ({ name, value })),
      );
    });
  },
);

// Without a deadline, retrying one of these failures would run into the test timeout.
test(
  "an open that fails for another reason fails at once, without a wait report",
  { skip: engine.skip, timeout: 4000 },
  async () => {
    await withTarget(async (path) => {
      const missing = join(path, "..", "none", "app.duckdb");
      const garbage = join(path, "..", "garbage.duckdb");
      writeFileSync(garbage, "not a database ".repeat(1000));
      for (const target of [missing, garbage]) {
        const { onLockWait, reports } = recorder();
        const error = await Effect.runPromise(
          Effect.flip(openInstance(target, { onLockWait })),
          // Interrupts a wrong retry loop when the test times out.
          { signal: AbortSignal.timeout(3000) },
        );
        assert.match(error.message, /^Cannot open the DuckDB database .*\.duckdb: .+/);
        assert.deepEqual(reports, []);
      }
    });
  },
);

native("a bounded open, for tests, fails with the engine's message", async () => {
  await withTarget(async (path) => {
    const { release } = await holdFromChild(path, 30_000);
    const { onLockWait, reports } = recorder();
    const error = await Effect.runPromise(
      Effect.flip(openInstance(path, { onLockWait, retryFor: 200 })),
    );
    assert.match(
      error.message,
      new RegExp(
        `^Another process holds the DuckDB database ${escaped(path)} \\(DuckDB allows one writing process\\): IO Error: Could not set lock on file `,
      ),
    );
    assert.equal(reports.length, 1);
    await release();
  });
});

native("a read-only open is refused while another process writes", async () => {
  await withTarget(async (path) => {
    const { exited } = await holdFromChild(path, 800);
    const error = await Effect.runPromise(
      Effect.flip(openInstance(path, { readOnly: true, retryFor: 100 })),
    );
    assert.match(error.message, /^Another process holds the DuckDB database/);
    await exited;
  });
});

native("two operations on one path in one process run one after the other", async () => {
  await withTarget(async (path) => {
    const events: string[] = [];
    const first = withDatabase(path, {}, (connection) =>
      Effect.promise(async () => {
        events.push("first opened");
        await connection.run("CREATE TABLE main.t (id INTEGER)");
        await new Promise((done) => setTimeout(done, 50));
        events.push("first done");
      }),
    );
    const second = withDatabase(path, {}, (connection) =>
      Effect.promise(async () => {
        events.push("second opened");
        return (
          await connection.runAndReadAll(
            "SELECT count(*)::INTEGER AS n FROM duckdb_tables() WHERE table_name = 't'",
          )
        ).getRowObjectsJson()[0]?.["n"];
      }),
    );
    const [, seen] = await Promise.all([
      Effect.runPromise(serialize(path, first)),
      Effect.runPromise(serialize(path, second)),
    ]);
    assert.deepEqual(events, ["first opened", "first done", "second opened"]);
    // The second operation sees the first one's committed table.
    assert.equal(seen, 1);
  });
});

// ---------------------------------------------------------------------------
// Native migration conformance (ADR 0008 Decision 3, check 4): each target is a fresh file.

const targets: NativeTargets = { skip: engine.skip, withTarget };

migrationConformance("DuckDB", {
  dialect,
  executor,
  fromDatabaseSchema,
  schemas: conformanceSchemas,
  targets,
});

// ---------------------------------------------------------------------------
// Execution (ADR 0014 Decision 8, driver list): migrations generated by the dialect.

/** The declared model of a schema document. */
const modelOf = (text: string): DatabaseSchema =>
  Effect.runSync(Effect.flatMap(dialect.parse(text), (items) => dialect.toDatabaseSchema(items)));

const encode = (migration: DatabaseMigration, before: DatabaseSchema, after: DatabaseSchema) =>
  Effect.runSync(Effect.flatMap(lowerMigration(migration, before, after), encodeMigration));

/** The up migration between two models, every removal resolved with `action` when given. */
const upMigration = (
  before: DatabaseSchema,
  after: DatabaseSchema,
  action?: "drop" | "drop_if_empty",
): DatabaseMigration =>
  Effect.runSync(
    Effect.gen(function* () {
      const pending = yield* prepareMigrationDecisions(before, after);
      if (action === undefined) {
        return planDatabaseMigration(yield* diffDatabases(before, after));
      }
      const supplied = {
        ...pending,
        decisions: pending.decisions.map((decision) => ({ ...decision, resolution: { action } })),
      };
      const { diff } = yield* resolveMigrationDecisions(before, after, supplied);
      return planDatabaseMigration(diff);
    }),
  );

interface Step {
  readonly action?: "drop" | "drop_if_empty";
  readonly schema: string;
}

const sha256 = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

/** Migration files 1…n from the empty database through each schema, with down SQL. */
const migrationFiles = (steps: readonly (string | Step)[]) => {
  const models = [
    modelOf(""),
    ...steps.map((step) => modelOf(typeof step === "string" ? step : step.schema)),
  ];
  const files = steps.map((step, index): MigrationSource => {
    const before = models[index]!;
    const after = models[index + 1]!;
    const up = upMigration(before, after, typeof step === "string" ? undefined : step.action);
    const sql = encode(up, before, after);
    const downPlan = planDownMigration(up);
    return {
      down:
        typeof downPlan === "string"
          ? { reason: downPlan }
          : { sql: encode(downPlan, after, before) },
      id: index + 1,
      sha256: sha256(sql),
      sql,
    };
  });
  return { files, models };
};

class VerifyError extends Error {}

/** A verifier with the CLI's shape: any structural difference fails with the stage. */
const verify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
  Effect.flatMap(Effect.orDie(diffDatabases(expected, actual)), (diff) =>
    diff.changes.length
      ? Effect.fail(new VerifyError(`Database schema differs (${stage}): ${diff.changes.length}`))
      : Effect.void,
  );

const apply = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  start?: MigrationCheckpoint,
) => Effect.runPromise(applyMigrations(target, files, desired, verify, start));

const applyFailure = (
  target: string,
  files: readonly MigrationSource[],
  desired: DatabaseSchema,
  options?: RunOptions,
) =>
  Effect.runPromise(
    Effect.flip(runMigrations("up", target, files, desired, verify, undefined, options)),
  ).then((error) => {
    // The driver reports every failure, the verifier's included, as its own error.
    assert.ok(error instanceof DuckdbExecutionError, String(error));
    return error;
  });

const checkpointOf = (target: string) => Effect.runPromise(executor.checkpoint(target));

/** Runs `sql` on the file with the driver's instance options and returns the last rows. */
const exec = (path: string, sql: string) =>
  Effect.runPromise(
    withDatabase(path, {}, (connection) =>
      Effect.promise(async () => (await connection.runAndReadAll(sql)).getRowObjectsJson()),
    ),
  );

const historyRows = (path: string) =>
  exec(
    path,
    `SELECT id, sha256, dialect, format_version, database_json, catalog_json, engine_version,
       applied_at FROM main."__uncutsql_migrations" ORDER BY id`,
  );

const tableExists = async (path: string, name: string) =>
  (
    await exec(
      path,
      `SELECT count(*)::INTEGER AS n FROM duckdb_tables() WHERE table_name = '${name}'`,
    )
  )[0]?.["n"] === 1;

/** The live canonical model and fingerprint. */
const live = (path: string) =>
  Effect.runPromise(
    withDatabase(path, {}, (connection) =>
      Effect.all({
        fingerprint: catalogFingerprint(connection),
        model: inspectDatabase(connection),
      }),
    ),
  );

const steps = [
  "CREATE TABLE t (a INTEGER PRIMARY KEY DEFAULT 1)",
  "CREATE TABLE t (a INTEGER PRIMARY KEY DEFAULT 1); CREATE SCHEMA app; CREATE TABLE app.u (b VARCHAR)",
  `CREATE TABLE t (a INTEGER PRIMARY KEY DEFAULT 1, c VARCHAR); CREATE SCHEMA app;
   CREATE TABLE app.u (b VARCHAR); CREATE INDEX u_b ON app.u (b); CREATE VIEW app.v AS SELECT b FROM app.u`,
];

test("the executor has apply, checkpoint, rollback and the dialect only", () => {
  assert.deepEqual(Object.keys(executor).toSorted(), [
    "apply",
    "checkpoint",
    "dialect",
    "experimental",
    "name",
    "rollback",
  ]);
  assert.equal(executor.dialect, "duckdb");
  // ADR 0040: experimental, accepted as experimentalDriver: "duckdb".
  assert.equal(executor.experimental, true);
  assert.equal(executor.name, "duckdb");
});

test("apply refuses reserved desired names, invalid files and targets before opening", async () => {
  const target = join("/nonexistent-uncutsql", "app.duckdb");
  for (const reserved of [
    "CREATE TABLE __uncutsql_other (a INTEGER)",
    "CREATE TABLE t (__uncutsql_a INTEGER)",
    "CREATE SCHEMA __UNCUTSQL_s",
  ]) {
    const error = await applyFailure(target, [], modelOf(reserved));
    assert.match(error.message, /reserves names starting with __uncutsql_/, reserved);
  }
  const { files, models } = migrationFiles(steps.slice(0, 1));
  const tampered = [{ ...files[0]!, sql: `${files[0]!.sql}\n` }];
  const invalid = await applyFailure(target, tampered, models[1]!);
  assert.equal(invalid.message, "Invalid migration IDs, SQL or checksums");
  const memory = await applyFailure(":memory:", files, models[1]!);
  assert.match(memory.message, /expected the path of a DuckDB database file/);
});

native("checkpoint of a missing file is empty and creates nothing", async () => {
  await withTarget(async (path) => {
    assert.deepEqual(await checkpointOf(path), { id: 0, sha256: null });
    assert.equal(existsSync(path), false);
    await exec(path, "CREATE TABLE x (a INTEGER)");
    assert.deepEqual(await checkpointOf(path), { id: 0, sha256: null });
    assert.equal(await tableExists(path, "__uncutsql_migrations"), false);
  });
});

native("apply creates and fills the history, resumes from a checkpoint and no-ops", async () => {
  const { files, models } = migrationFiles(steps);
  await withTarget(async (path) => {
    assert.deepEqual(await apply(path, files.slice(0, 1), models[1]!), {
      appliedIds: [1],
      lastAppliedId: 1,
    });
    const first = await checkpointOf(path);
    assert.deepEqual(first, { id: 1, sha256: files[0]!.sha256 });
    assert.deepEqual(await apply(path, files.slice(1), models[3]!, first), {
      appliedIds: [2, 3],
      lastAppliedId: 3,
    });
    assert.deepEqual(await apply(path, files, models[3]!), { appliedIds: [], lastAppliedId: 3 });

    const rows = await historyRows(path);
    assert.deepEqual(
      rows.map((row) => [row["id"], row["sha256"], row["dialect"], row["format_version"]]),
      files.map((file) => [file.id, file.sha256, "duckdb", 1]),
    );
    const state = await live(path);
    const tip = rows.at(-1)!;
    assert.deepEqual(JSON.parse(String(tip["database_json"])), state.model);
    assert.deepEqual(JSON.parse(String(tip["catalog_json"])), state.fingerprint);
    assert.equal(tip["engine_version"], supportedVersion);
    assert.equal(typeof tip["applied_at"], "string");
    // The table has the exact DDL of the ADR.
    const columns = await exec(
      path,
      `SELECT column_name, data_type FROM duckdb_columns()
       WHERE table_name = '__uncutsql_migrations' ORDER BY column_index`,
    );
    assert.deepEqual(
      columns.map((row) => `${row["column_name"]} ${row["data_type"]}`),
      [
        "id INTEGER",
        "sha256 VARCHAR",
        "dialect VARCHAR",
        "format_version INTEGER",
        "database_json VARCHAR",
        "catalog_json VARCHAR",
        "engine_version VARCHAR",
        "applied_at TIMESTAMP WITH TIME ZONE",
      ],
    );
  });
});

native("history is validated: a non-table, a wrong format and mismatched rows fail", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  const cases: readonly (readonly [string, RegExp])[] = [
    [
      `CREATE VIEW main."__uncutsql_migrations" AS SELECT 1 AS id`,
      /^The reserved applied-history name is not a table$/,
    ],
    [
      historyDdl.replace(",\n  applied_at TIMESTAMP WITH TIME ZONE NOT NULL", ""),
      /^Unrecognized applied-history table format$/,
    ],
    [
      historyDdl.replace("applied_at TIMESTAMP WITH TIME ZONE", "applied_at TIMESTAMP"),
      /^Unrecognized applied-history table format$/,
    ],
    [
      historyDdl.replace("INTEGER PRIMARY KEY", "INTEGER NOT NULL"),
      /^Unrecognized applied-history table format$/,
    ],
    [
      historyDdl.replace("sha256 VARCHAR NOT NULL", "sha256 VARCHAR"),
      /^Unrecognized applied-history table format$/,
    ],
  ];
  for (const [setup, message] of cases) {
    await withTarget(async (path) => {
      await exec(path, setup);
      assert.match((await applyFailure(path, files, models[1]!)).message, message);
      assert.match(
        (await Effect.runPromise(Effect.flip(executor.checkpoint(path)))).message,
        message,
      );
    });
  }
  for (const update of ["dialect = 'sqlite'", "format_version = 2", "sha256 = 'x'"]) {
    await withTarget(async (path) => {
      await apply(path, files, models[1]!);
      await exec(path, `UPDATE main."__uncutsql_migrations" SET ${update}`);
      assert.match(
        (await applyFailure(path, files, models[1]!)).message,
        /^Applied migration history is not a matching prefix/,
        update,
      );
    });
  }
});

native(
  "a failing statement rolls back its file, names the statement and sends no COMMIT",
  async () => {
    const { files, models } = migrationFiles([
      "CREATE TABLE t (a VARCHAR)",
      "CREATE TABLE t (a VARCHAR); CREATE TABLE u (b INTEGER)",
      "CREATE TABLE t (a INTEGER); CREATE TABLE u (b INTEGER); CREATE TABLE w (c INTEGER)",
    ]);
    await withTarget(async (path) => {
      await apply(path, files.slice(0, 1), models[1]!);
      await exec(path, "INSERT INTO t VALUES ('abc')");
      const sent: string[] = [];
      const error = await applyFailure(path, files, models[3]!, {
        trace: (sql) => sent.push(sql),
      });
      assert.match(error.message, /^Execute migration 3, statement \d+ \(ALTER TABLE main\.t /);
      assert.match(error.message, /Conversion Error/);
      assert.match(error.message, /; migrations 2 were committed before this failure$/);
      assert.equal(error.migrationId, 3);
      assert.deepEqual(error.appliedIds, [2]);
      const failed = Number(/statement (\d+)/.exec(error.message)?.[1]);
      assert.equal(error.statementNumber, failed);
      // After the failing statement, only ROLLBACK is sent.
      const at = sent.findLastIndex((sql) => sql.startsWith("ALTER TABLE main.t"));
      assert.deepEqual(sent.slice(at + 1), ["ROLLBACK"]);
      assert.equal(await tableExists(path, "u"), true);
      assert.equal(await tableExists(path, "w"), false);
      assert.deepEqual(await exec(path, "SELECT a FROM t"), [{ a: "abc" }]);
      assert.deepEqual(await checkpointOf(path), { id: 2, sha256: files[1]!.sha256 });
      assert.deepEqual(
        (await historyRows(path)).map((row) => row["id"]),
        [1, 2],
      );
    });
  },
);

native("rollback undoes the latest migration, down to the empty database", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 2));
  await withTarget(async (path) => {
    await apply(path, [], models[0]!);
    const empty = await live(path);
    await apply(path, files, models[2]!);
    const rollback = async (start: MigrationCheckpoint, file: MigrationSource) =>
      Effect.runPromise(rollbackMigration(path, [file], models[0]!, verify, start));
    assert.deepEqual(await rollback(await checkpointOf(path), files[1]!), {
      appliedIds: [],
      lastAppliedId: 1,
      rolledBackId: 2,
    });
    assert.deepEqual((await live(path)).model, Effect.runSync(canonicalDatabaseSchema(models[1]!)));
    assert.deepEqual(await checkpointOf(path), { id: 1, sha256: files[0]!.sha256 });
    assert.deepEqual(await rollback(await checkpointOf(path), files[0]!), {
      appliedIds: [],
      lastAppliedId: 0,
      rolledBackId: 1,
    });
    assert.deepEqual(await live(path), empty);
    assert.deepEqual(await checkpointOf(path), { id: 0, sha256: null });
    assert.deepEqual(await historyRows(path), []);
  });
});

native(
  "drift: structural through verifySchema, expression-only through the fingerprint",
  async () => {
    const { files, models } = migrationFiles(steps.slice(0, 2));
    await withTarget(async (path) => {
      await apply(path, files.slice(0, 1), models[1]!);
      await exec(path, "ALTER TABLE t ADD COLUMN extra INTEGER");
      const structural = await applyFailure(path, files, models[2]!);
      assert.match(structural.message, /^Database schema differs \(applied\): 1$/);
      await exec(path, "ALTER TABLE t DROP COLUMN extra");
      await exec(path, "ALTER TABLE t ALTER COLUMN a SET DEFAULT 2");
      const expression = await applyFailure(path, files, models[2]!);
      assert.equal(
        expression.message,
        "Database catalog differs from the last applied migration: columns",
      );
      await exec(path, `UPDATE main."__uncutsql_migrations" SET engine_version = 'v1.4.3'`);
      assert.match(
        (await applyFailure(path, files, models[2]!)).message,
        /: columns\. The engine changed from version\(\) v1\.4\.3 to v2\.0\.1: an engine upgrade/,
      );
      assert.deepEqual(await checkpointOf(path), { id: 1, sha256: files[0]!.sha256 });
    });
  },
);

native("an untracked nonempty database is refused", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  for (const setup of ["CREATE TABLE x (a INTEGER)", "CREATE SCHEMA app"]) {
    await withTarget(async (path) => {
      await exec(path, setup);
      assert.equal(
        (await applyFailure(path, files, models[1]!)).message,
        "Refusing to apply to a nonempty database without migration history; apply to an empty database (adopt is not available for DuckDB)",
      );
      assert.equal(await tableExists(path, "__uncutsql_migrations"), false);
    });
  }
});

native("the drop guard refuses a nonempty table and nothing is applied", async () => {
  const { files, models } = migrationFiles([
    "CREATE TABLE audit (a INTEGER); CREATE TABLE keep (a INTEGER)",
    {
      action: "drop_if_empty",
      schema: "CREATE TABLE keep (a INTEGER); CREATE TABLE w (b INTEGER)",
    },
  ]);
  assert.match(files[1]!.sql, /SELECT error\(/);
  await withTarget(async (path) => {
    await apply(path, files.slice(0, 1), models[1]!);
    await exec(path, "INSERT INTO audit VALUES (1)");
    const error = await applyFailure(path, files, models[2]!);
    assert.match(
      error.message,
      /^Execute migration 2, statement \d+ \(SELECT error\(.*drop_if_empty: main\.audit contains data/,
    );
    assert.equal(await tableExists(path, "audit"), true);
    assert.equal(await tableExists(path, "w"), false);
    await exec(path, "DELETE FROM audit");
    assert.deepEqual(await apply(path, files, models[2]!), { appliedIds: [2], lastAppliedId: 2 });
    assert.equal(await tableExists(path, "audit"), false);
  });
});

/** Longer than the 5 s after which a run used to give up. */
const longHold = 6000;

native("checkpoint waits for a child process holding the file and reports once", async () => {
  await withTarget(async (path) => {
    const { exited } = await holdFromChild(path, longHold);
    const { onLockWait, reports } = recorder();
    const started = Date.now();
    assert.deepEqual(await Effect.runPromise(executor.checkpoint(path, { onLockWait })), {
      id: 0,
      sha256: null,
    });
    assert.ok(Date.now() - started > 5000, "the checkpoint outlasted the former bound");
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, waitReport(path));
    await exited;
  });
});

native("apply waits for a child process holding the file and reports once", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withTarget(async (path) => {
    const { exited } = await holdFromChild(path, longHold);
    const { onLockWait, reports } = recorder();
    const started = Date.now();
    const result = await Effect.runPromise(
      executor.apply(path, files, models[1]!, verify, undefined, { onLockWait }),
    );
    assert.ok(Date.now() - started > 5000, "the apply outlasted the former bound");
    assert.deepEqual(result, { appliedIds: [1], lastAppliedId: 1 });
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, waitReport(path));
    await exited;
  });
});

native("an interrupted waiting run applies nothing and leaves the queue usable", async () => {
  const { files, models } = migrationFiles(steps.slice(0, 1));
  await withTarget(async (path) => {
    const { release } = await holdFromChild(path, 30_000);
    const { onLockWait, reported } = recorder();
    const controller = new AbortController();
    const waiting = Effect.runPromiseExit(
      executor.apply(path, files, models[1]!, verify, undefined, { onLockWait }),
      { signal: controller.signal },
    );
    await reported;
    // A run queued behind the waiting one is interrupted before its turn.
    const queued = new AbortController();
    const behind = Effect.runPromiseExit(executor.apply(path, files, models[1]!, verify), {
      signal: queued.signal,
    });
    queued.abort();
    assert.ok(Exit.hasInterrupts(await behind));
    assert.equal(queuedPaths(), 1);
    controller.abort();
    assert.ok(Exit.hasInterrupts(await waiting));
    await release();
    // Anything still retrying would open the released file within this pause.
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(await tableExists(path, "__uncutsql_migrations"), false);
    assert.equal(await tableExists(path, "t"), false);
    assert.equal(queuedPaths(), 0);
  });
});

// Applies the files given as JSON from another process, with the default report on stderr.
const applyScript = `const { Effect } = await import(process.argv[1]);
const { executor } = await import(process.argv[2]);
const { desired, files } = JSON.parse(process.argv[4]);
const result = await Effect.runPromise(
  executor.apply(process.argv[3], files, desired, () => Effect.void),
);
console.log(JSON.stringify(result));`;

native("two concurrent applies from two processes both succeed", async () => {
  const { files, models } = migrationFiles(steps);
  await withTarget(async (path) => {
    let stdout = "";
    let stderr = "";
    let exited: Promise<number | null> | undefined;
    // Holds the file in the first run's first transaction while the second process starts.
    const slowVerify = (actual: DatabaseSchema, expected: DatabaseSchema, stage: string) =>
      Effect.gen(function* () {
        if (exited === undefined) {
          const child = spawn(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              applyScript,
              import.meta.resolve("effect"),
              import.meta.resolve("../src/index.ts"),
              path,
              JSON.stringify({ desired: models[3], files }),
            ],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          child.stdout.on("data", (chunk) => (stdout += String(chunk)));
          child.stderr.on("data", (chunk) => (stderr += String(chunk)));
          exited = new Promise((resolve) => child.on("close", resolve));
          yield* Effect.sleep(longHold);
          assert.equal(stdout, "", "the second run is still waiting");
        }
        yield* verify(actual, expected, stage);
      });
    const first = await Effect.runPromise(applyMigrations(path, files, models[3]!, slowVerify));
    assert.deepEqual(first, { appliedIds: [1, 2, 3], lastAppliedId: 3 });
    assert.equal(await exited, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), { appliedIds: [], lastAppliedId: 3 });
    assert.match(stderr.trim(), waitReport(path));
    assert.equal(stderr.match(/Waiting for the DuckDB database/g)?.length, 1);
    assert.deepEqual(
      (await historyRows(path)).map((row) => row["id"]),
      [1, 2, 3],
    );
  });
});

native("two concurrent applies in one process record each migration once", async () => {
  const { files, models } = migrationFiles(steps);
  await withTarget(async (path) => {
    const results = await Promise.all([
      apply(path, files, models[3]!),
      apply(path, files, models[3]!),
    ]);
    assert.deepEqual(
      results.flatMap((result) => result.appliedIds).toSorted(),
      files.map((file) => file.id),
    );
    assert.deepEqual(
      results.map((result) => result.lastAppliedId),
      [3, 3],
    );
    assert.deepEqual(
      (await historyRows(path)).map((row) => row["id"]),
      [1, 2, 3],
    );
  });
});

// Opens the file, begins a transaction, runs the statements and exits without committing.
const exitScript = `const { DuckDBInstance } = await import(process.argv[1]);
const instance = await DuckDBInstance.create(process.argv[2], JSON.parse(process.argv[3]));
const connection = await instance.connect();
await connection.run("BEGIN TRANSACTION");
for (const sql of JSON.parse(process.argv[4])) await connection.run(sql);
process.exit(7);`;

native(
  "a child process exiting inside a migration leaves the previous state; the next apply succeeds",
  async () => {
    const { files, models } = migrationFiles(steps);
    await withTarget(async (path) => {
      await apply(path, files.slice(0, 1), models[1]!);
      const before = await live(path);
      const body = Effect.runSync(checkScript(files[1]!.sql)).map((statement) => statement.sql);
      const code = await new Promise<number | null>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            exitScript,
            bindingsUrl,
            path,
            JSON.stringify(instanceOptions),
            JSON.stringify(body),
          ],
          { stdio: "ignore" },
        );
        child.on("error", reject);
        child.on("exit", resolve);
      });
      assert.equal(code, 7);
      assert.deepEqual(await live(path), before);
      assert.deepEqual(await checkpointOf(path), { id: 1, sha256: files[0]!.sha256 });
      assert.deepEqual(await apply(path, files, models[3]!), {
        appliedIds: [2, 3],
        lastAppliedId: 3,
      });
    });
  },
);

native("ATTACH is refused by the allowlist, and by the engine when executed directly", async () => {
  await withTarget(async (path) => {
    const other = join(path, "..", "other.duckdb");
    const sql = `BEGIN;\nATTACH '${other}' AS other;\nCOMMIT;\n`;
    const file: MigrationSource = { id: 1, sha256: sha256(sql), sql };
    const refused = await applyFailure(path, [file], modelOf(""));
    assert.match(refused.message, /^Migration 1: Invalid migration script: .*not allowed/);
    assert.equal(refused.statementNumber, 2);
    assert.deepEqual(await checkpointOf(path), { id: 0, sha256: null });
    const direct = await Effect.runPromise(
      Effect.flip(
        withDatabase(path, {}, (connection) =>
          Effect.tryPromise({
            catch: (cause) => new Error(String(cause)),
            try: () => connection.run(`ATTACH '${other}' AS other`),
          }),
        ),
      ),
    );
    assert.match(direct.message, /file system operations are disabled by configuration/);
    assert.equal(existsSync(other), false);
  });
});
