// The MySQL 8.4 LTS driver (ADR 0010): the migration executor. `apply` and `rollback` follow the
// PostgreSQL driver's loop with Decision 7's differences: a session-level GET_LOCK held for the
// whole run, and each file run statement by statement with a progress row. `adopt`, `compact` and
// `extract` are not exported. This entry point exposes no mysql2 type.
import { createHash } from "node:crypto";

import { Effect } from "effect";

import { continuesRun, migrationRun, nextMigration } from "@uncutsql/core";
import type {
  DatabaseSchema,
  ExecutionResult,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { canonicalDatabaseSchema } from "@uncutsql/mysql";

import { catalogFingerprint, fingerprintDifferences } from "./catalog.ts";
import {
  checkNameCase,
  openConnection,
  parseTarget,
  passwordVariable,
  readLowerCaseTableNames,
  redactMessage,
  setUpSession,
  verifyServerVersion,
} from "./connection.ts";
import type { MysqlSession, MysqlTarget } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import {
  acquireLock,
  createTables,
  finishMigration,
  lockName,
  readHistory,
  readProgress,
  recordProgressError,
  releaseLock,
  startProgress,
  updateProgress,
} from "./history.ts";
import type { HistoryState, LiveState } from "./history.ts";
import { inspectDatabase } from "./inspect.ts";
import type { LiveSchema } from "./inspect.ts";
import { checkScript, excerpt } from "./script.ts";

export {
  checkNameCase,
  checkServerVersion,
  lowerCaseNamesMessage,
  parseTarget,
  passwordVariable,
  redactMessage,
  redactTarget,
  sessionSqlMode,
  sessionStatements,
} from "./connection.ts";
export type { MysqlSession, MysqlTarget } from "./connection.ts";
export { MysqlExecutionError } from "./error.ts";
export { historyTables, inspectDatabase, parseColumnType } from "./inspect.ts";
export type { InspectionQuery, LiveSchema } from "./inspect.ts";
export { catalogFingerprint, fingerprintDifferences } from "./catalog.ts";
export type { CatalogFingerprint, FingerprintQuery } from "./catalog.ts";
export { checkScript, splitScript } from "./script.ts";
export type { ScriptGuard, ScriptStatement } from "./script.ts";

const reservedPrefix = "__uncutsql_";

const digest = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

const fail = (message: string) => Effect.fail(new MysqlExecutionError({ message }));

const environmentPassword = (): readonly string[] => {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.[passwordVariable];
  return value === undefined || value === "" ? [] : [value];
};

const redact = (message: string, target: string) =>
  redactMessage(message, target, environmentPassword());

const databaseNames = (model: DatabaseSchema): string[] =>
  (model.namespaces ?? []).map((namespace) => namespace.name);

const declaredNames = (model: DatabaseSchema): string[] => [
  ...databaseNames(model),
  ...model.tables.map((table) => table.name),
  ...(model.views ?? []).map((view) => view.name),
];

const reservedNames = (model: DatabaseSchema): boolean =>
  [
    ...declaredNames(model),
    ...model.tables.flatMap((table) => (table.indexes ?? []).map((index) => index.name)),
  ].some((name) => name.toLowerCase().startsWith(reservedPrefix));

/** The canonical live model and the catalog fingerprint of the connection's and `databases`. */
const inspect = (session: MysqlSession, databases: readonly string[]) =>
  Effect.gen(function* () {
    const live = yield* inspectDatabase(session, databases);
    const fingerprint = yield* catalogFingerprint(session, databases);
    return { fingerprint, live };
  });

type Inspection = Effect.Success<ReturnType<typeof inspect>>;

const stateOf = (inspection: Inspection): LiveState => ({
  fingerprint: inspection.fingerprint,
  snapshot: inspection.live.schema,
});

/** One driver connection on `target`, set up and version-checked, closed afterwards. */
const withConnection = <A, E, R>(
  target: string,
  use: (session: MysqlSession, parsed: MysqlTarget, version: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | MysqlExecutionError, R> =>
  Effect.gen(function* () {
    const parsed = yield* parseTarget(target);
    return yield* Effect.acquireUseRelease(
      openConnection(parsed),
      (connection) =>
        Effect.gen(function* () {
          yield* setUpSession(connection, parsed);
          const version = yield* verifyServerVersion(connection, parsed);
          return yield* use(connection, parsed, version);
        }),
      (connection) => Effect.promise(() => connection.close().catch(() => undefined)),
    );
  });

const checkpoint: MigrationExecutor<MysqlExecutionError>["checkpoint"] = (target) =>
  withConnection(target, (session) =>
    Effect.map(readHistory(session, false), (history) => ({
      id: history.lastId,
      sha256: history.sha256,
    })),
  ).pipe(
    Effect.mapError((error) => new MysqlExecutionError({ message: redact(error.message, target) })),
  );

const runMigrations = <V extends Error, RV>(
  direction: "up" | "down",
  target: string,
  migrations: readonly MigrationSource[],
  desired: DatabaseSchema,
  verifySchema: (
    actual: DatabaseSchema,
    expected: DatabaseSchema,
    stage: "applied" | "desired",
  ) => Effect.Effect<void, V, RV>,
  start?: MigrationCheckpoint,
): Effect.Effect<ExecutionResult, MysqlExecutionError, RV> =>
  Effect.gen(function* () {
    if (reservedNames(desired)) {
      return yield* fail(
        `This executor reserves names starting with ${reservedPrefix}, including __uncutsql_migrations and __uncutsql_progress`,
      );
    }
    const down = direction === "down";
    const run = migrationRun(direction, migrations, start, digest);
    if (!run) {
      return yield* fail("Invalid migration IDs, SQL or checksums");
    }
    const { lastId } = run;
    const appliedIds: number[] = [];
    let currentId: number | undefined;

    const verifyDesired = (live: LiveSchema) =>
      Effect.gen(function* () {
        const expected = yield* Effect.try({
          catch: (cause) =>
            new MysqlExecutionError({ message: `Invalid desired model: ${describeCause(cause)}` }),
          try: () => canonicalDatabaseSchema(desired, live.defaults),
        });
        yield* verifySchema(live.schema, expected, "desired");
      });

    return yield* withConnection(target, (session, parsed, serverVersion) =>
      Effect.gen(function* () {
        const lowerCaseTableNames = yield* readLowerCaseTableNames(session, parsed);
        yield* checkNameCase(lowerCaseTableNames, declaredNames(desired));
        const fold = (name: string) => (lowerCaseTableNames === 0 ? name : name.toLowerCase());

        /** Structural, then exact fingerprint equality with a recorded state. */
        const verifyApplied = (actual: Inspection, expected: HistoryState, label: string) =>
          Effect.gen(function* () {
            yield* verifySchema(actual.live.schema, expected.snapshot, "applied");
            const changed = fingerprintDifferences(actual.fingerprint, expected.fingerprint);
            if (!changed.length) {
              return;
            }
            const upgrade =
              expected.serverVersion !== undefined && expected.serverVersion !== serverVersion
                ? `. The server changed from MySQL ${expected.serverVersion} to ${serverVersion}: a server upgrade can change catalog text without a schema change`
                : "";
            return yield* fail(
              `Database catalog differs from ${label}: ${changed.join(", ")}${upgrade}`,
            );
          });

        const lock = lockName(parsed.database, lowerCaseTableNames);
        return yield* Effect.acquireUseRelease(
          acquireLock(session, parsed.database, lock),
          () =>
            Effect.gen(function* () {
              let tablesReady = false;
              while (true) {
                currentId = undefined;
                const history = yield* readHistory(session, down);
                // The tip read by the caller is rechecked under the lock.
                if (
                  !continuesRun(run, migrations, start, {
                    id: history.lastId,
                    sha256: history.sha256,
                  })
                ) {
                  return yield* fail(
                    "Database checkpoint is not a matching prefix of the supplied migrations",
                  );
                }
                const progress = yield* readProgress(session);
                if (progress !== undefined) {
                  return yield* fail(
                    `Migration ${progress.id} has an unfinished ${progress.direction} run (statement ${progress.statementsDone} of ${progress.statementsTotal} done); resumption is not implemented`,
                  );
                }
                const databases = [
                  ...new Set([
                    ...databaseNames(desired),
                    ...databaseNames(history.tip.snapshot),
                    ...databaseNames(history.previous.snapshot),
                  ]),
                ];
                const actual = yield* inspect(session, databases);
                if (history.lastId === 0) {
                  const { schema } = actual.live;
                  if (schema.tables.length > 0 || (schema.views?.length ?? 0) > 0) {
                    return yield* fail(
                      "Refusing to apply to a nonempty database without migration history; apply to an empty database (adopt is not available for MySQL)",
                    );
                  }
                  const existing = new Set([
                    fold(parsed.database),
                    ...databaseNames(schema).map(fold),
                  ]);
                  const taken = databaseNames(desired).find((name) => existing.has(fold(name)));
                  if (taken !== undefined) {
                    return yield* fail(
                      `uncutsql creates the databases it declares; ${taken} already exists`,
                    );
                  }
                }
                yield* verifyApplied(actual, history.tip, "the last applied migration");
                const next = nextMigration(run, migrations, history.lastId);
                if (!next) {
                  if (!down) {
                    yield* verifyDesired(actual.live);
                  }
                  return { done: true, id: history.lastId } as const;
                }
                currentId = next.id;
                let sql = next.sql;
                if (down) {
                  if (!next.down || !("sql" in next.down)) {
                    return yield* fail(
                      `Cannot roll back migration ${next.id}. ${next.down?.reason ?? "No down SQL is available."}`,
                    );
                  }
                  sql = next.down.sql;
                }
                const statements = yield* checkScript(sql);
                if (!tablesReady) {
                  yield* createTables(session);
                  tablesReady = true;
                }
                const id = next.id;
                const total = statements.length;
                yield* startProgress(session, next, direction, total, stateOf(actual));
                let state = actual;
                for (const statement of statements) {
                  yield* Effect.tryPromise({
                    catch: (cause) =>
                      new MysqlExecutionError({
                        message: `Migration ${id} stopped at statement ${statement.number} of ${total} (${excerpt(statement.sql)}): ${describeCause(cause)}`,
                        migrationId: id,
                        statementCount: total,
                        statementNumber: statement.number,
                      }),
                    try: () => session.query(statement.sql),
                  }).pipe(
                    Effect.tapError((error) =>
                      Effect.ignore(recordProgressError(session, id, error.message)),
                    ),
                  );
                  state = yield* inspect(session, databases);
                  yield* updateProgress(session, id, statement.number, stateOf(state));
                }
                // The file is recorded only once its result is verified; a failure here leaves
                // the progress row at the last statement with the error.
                const verified = state;
                yield* Effect.gen(function* () {
                  if (down) {
                    yield* verifyApplied(verified, history.previous, `migration ${id - 1}`);
                  } else if (id === lastId) {
                    yield* verifyDesired(verified.live);
                  }
                }).pipe(
                  Effect.tapError((error) =>
                    Effect.ignore(recordProgressError(session, id, error.message)),
                  ),
                );
                yield* finishMigration(session, direction, next, stateOf(verified), serverVersion);
                if (down) {
                  return { done: true, id: id - 1, rolledBackId: id } as const;
                }
                appliedIds.push(id);
              }
            }),
          () => releaseLock(session, lock),
        );
      }),
    ).pipe(
      Effect.map((result): ExecutionResult => ({
        appliedIds,
        lastAppliedId: result.id,
        ...("rolledBackId" in result ? { rolledBackId: result.rolledBackId } : {}),
      })),
      Effect.mapError((error) => {
        const details = error instanceof MysqlExecutionError ? error : undefined;
        return new MysqlExecutionError({
          message: redact(
            `${error.message}${appliedIds.length ? `; migrations ${appliedIds.join(", ")} were committed before this failure` : ""}`,
            target,
          ),
          ...(currentId === undefined ? {} : { migrationId: currentId }),
          appliedIds: [...appliedIds],
          ...(details?.statementNumber === undefined
            ? {}
            : { statementNumber: details.statementNumber }),
          ...(details?.statementCount === undefined
            ? {}
            : { statementCount: details.statementCount }),
        });
      }),
    );
  });

export const applyMigrations: MigrationExecutor<MysqlExecutionError>["apply"] = (...args) =>
  runMigrations("up", ...args);

export const rollbackMigration: MigrationExecutor<MysqlExecutionError>["apply"] = (...args) =>
  runMigrations("down", ...args);

export const executor: MigrationExecutor<MysqlExecutionError> = {
  apply: applyMigrations,
  checkpoint,
  dialect: "mysql",
  rollback: rollbackMigration,
};
