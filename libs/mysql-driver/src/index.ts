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

import { catalogFingerprint, fingerprintDifferences } from "./catalog.ts";
import {
  checkNameCase,
  openConnection,
  parseTarget,
  readLowerCaseTableNames,
  redactMessageOf,
  setUpSession,
  verifyServerVersion,
} from "./connection.ts";
import type { MysqlConnection, MysqlSession, MysqlTarget } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import {
  acquireLock,
  createTables,
  deleteProgress,
  finishMigration,
  lockName,
  readHistory,
  readProgress,
  recordProgressError,
  releaseLock,
  startProgress,
  updateProgress,
} from "./history.ts";
import type { HistoryRules, HistoryState, LiveState } from "./history.ts";
import { StatementHook } from "./hook.ts";
import { inspectDatabase } from "./inspect.ts";
import type { LiveSchema } from "./inspect.ts";
import { mysqlProfile } from "./profile.ts";
import type { MysqlDriverProfile } from "./profile.ts";
import { differsMessage, resumption } from "./progress.ts";
import { excerpt, scriptProtocol } from "./script.ts";
import type { ScriptProtocol, ScriptStatement } from "./script.ts";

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
export type { MysqlSessionSettings } from "./connection.ts";
export { MysqlExecutionError } from "./error.ts";
export { historyTables, inspectDatabase, parseColumnType } from "./inspect.ts";
export type {
  ColumnDefaultReader,
  InspectionQueries,
  InspectionQuery,
  LiveSchema,
  MysqlIntrospection,
} from "./inspect.ts";
export { catalogFingerprint, fingerprintDifferences } from "./catalog.ts";
export type { CatalogFingerprint, FingerprintQueries, FingerprintQuery } from "./catalog.ts";
export { mysqlProfile } from "./profile.ts";
export type { MysqlDriverDialect, MysqlDriverProfile, MysqlGuardRules } from "./profile.ts";
export { checkScript, splitScript } from "./script.ts";
export type { ScriptGuard, ScriptStatement } from "./script.ts";

const reservedPrefix = "__uncutsql_";

const digest = (sql: string) => createHash("sha256").update(sql, "utf8").digest("hex");

const fail = (message: string) => Effect.fail(new MysqlExecutionError({ message }));

const environmentPassword = (variable: string): readonly string[] => {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.[variable];
  return value === undefined || value === "" ? [] : [value];
};

/** A profile with the values derived from it once per executor. */
interface Driver {
  readonly history: HistoryRules;
  readonly profile: MysqlDriverProfile;
  readonly script: ScriptProtocol;
}

const redact = (driver: Driver, message: string, target: string) =>
  redactMessageOf(
    driver.profile.targetScheme,
    message,
    target,
    environmentPassword(driver.profile.passwordVariable),
  );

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
const inspect = (driver: Driver, session: MysqlSession, databases: readonly string[]) =>
  Effect.gen(function* () {
    const live = yield* inspectDatabase(session, databases, driver.profile.introspection);
    const fingerprint = yield* catalogFingerprint(session, databases, driver.profile.fingerprint);
    return { fingerprint, live };
  });

type Inspection = Effect.Success<ReturnType<typeof inspect>>;

const stateOf = (inspection: Inspection): LiveState => ({
  fingerprint: inspection.fingerprint,
  snapshot: inspection.live.schema,
});

/** `statements 1–3`, `statement 1` or `no statement`. */
const committedRange = (done: number): string =>
  done === 0 ? "no statement" : done === 1 ? "statement 1" : `statements 1–${done}`;

/** Decision 3's message for statement `statement` failing with `cause`. */
const statementMessage = (
  down: boolean,
  id: number,
  statement: ScriptStatement,
  total: number,
  cause: unknown,
): string => {
  const done = statement.number - 1;
  const committed =
    done === 0
      ? "No statement is committed"
      : `${done === 1 ? "Statement 1 is" : `Statements 1–${done} are`} committed, because MySQL commits each DDL statement`;
  return `${down ? "The rollback of migration" : "Migration"} ${id} stopped at statement ${statement.number} of ${total} (${excerpt(statement.sql)}): ${describeCause(cause).replace(/\.$/, "")}. ${committed}. Fix the cause, then run ${down ? "down" : "apply"} again to resume at statement ${statement.number}.`;
};

/** Whether `cause` is the profile's guard violation: a guard found data (Decision 4). */
const checkViolated = (cause: unknown, errno: number): boolean =>
  typeof cause === "object" && cause !== null && (cause as { errno?: unknown }).errno === errno;

/** Ends the connection for the test hook; the next statements fail as on a lost connection. */
const endConnection = (session: MysqlConnection) =>
  Effect.promise(() => session.close().catch(() => undefined));

/** The message with the run's earlier committed migrations appended. */
const withCommitted = (message: string, appliedIds: readonly number[]): string => {
  if (!appliedIds.length) {
    return message;
  }
  const ids =
    appliedIds.length === 1
      ? `Migration ${appliedIds[0]} was`
      : `Migrations ${appliedIds.join(", ")} were`;
  return `${message.endsWith(".") ? message : `${message}.`} ${ids} committed before this failure.`;
};

/** One driver connection on `target`, set up and version-checked, closed afterwards. */
const withConnection = <A, E, R>(
  { profile }: Driver,
  target: string,
  use: (session: MysqlConnection, parsed: MysqlTarget, version: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | MysqlExecutionError, R> =>
  Effect.gen(function* () {
    const parsed = yield* parseTarget(target, undefined, profile);
    return yield* Effect.acquireUseRelease(
      openConnection(parsed, profile.session),
      (connection) =>
        Effect.gen(function* () {
          yield* setUpSession(connection, parsed, profile.session);
          const version = yield* verifyServerVersion(
            connection,
            parsed,
            profile.checkServerVersion,
          );
          return yield* use(connection, parsed, version);
        }),
      (connection) => Effect.promise(() => connection.close().catch(() => undefined)),
    );
  });

const checkpointOf =
  (driver: Driver): MigrationExecutor<MysqlExecutionError>["checkpoint"] =>
  (target) =>
    withConnection(driver, target, (session) =>
      Effect.map(readHistory(session, false, driver.history), (history) => ({
        id: history.lastId,
        sha256: history.sha256,
      })),
    ).pipe(
      Effect.mapError(
        (error) => new MysqlExecutionError({ message: redact(driver, error.message, target) }),
      ),
    );

const runMigrations = <V extends Error, RV>(
  driver: Driver,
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
    const hook = yield* StatementHook;
    const appliedIds: number[] = [];
    let currentId: number | undefined;

    const verifyDesired = (live: LiveSchema) =>
      Effect.gen(function* () {
        const expected = yield* Effect.try({
          catch: (cause) =>
            new MysqlExecutionError({ message: `Invalid desired model: ${describeCause(cause)}` }),
          try: () => driver.profile.dialect.canonicalDatabaseSchema(desired, live.defaults),
        });
        yield* verifySchema(live.schema, expected, "desired");
      });

    return yield* withConnection(driver, target, (session, parsed, serverVersion) =>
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
                const history = yield* readHistory(session, down, driver.history);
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
                const progress = yield* readProgress(session, driver.history);
                if (progress !== undefined) {
                  const { id: partial, statementsDone: done, statementsTotal: total } = progress;
                  // Decisions 3 and 5: a partial migration is completed in its own direction only.
                  if (progress.direction === "down") {
                    const stopped = `The rollback of migration ${partial} stopped at statement ${Math.min(done + 1, total)} of ${total}`;
                    if (!down) {
                      return yield* fail(`${stopped}; run down again to complete it`);
                    }
                    if (partial !== history.lastId) {
                      return yield* fail(
                        `${stopped}, but the applied history ends at migration ${history.lastId}; restore the database from a backup`,
                      );
                    }
                  } else {
                    const span = `${committedRange(done)} of ${total}`;
                    if (down) {
                      return yield* fail(
                        `Migration ${partial} is partly applied (${span}); run apply to complete it before rolling back`,
                      );
                    }
                    if (partial !== history.lastId + 1) {
                      return yield* fail(
                        `Migration ${partial} is partly applied (${span}), but the applied history ends at migration ${history.lastId}; restore the database from a backup`,
                      );
                    }
                  }
                }
                const databases = [
                  ...new Set([
                    ...databaseNames(desired),
                    ...databaseNames(history.tip.snapshot),
                    ...databaseNames(history.previous.snapshot),
                    ...databaseNames(progress?.state.snapshot ?? { tables: [] }),
                  ]),
                ];
                const actual = yield* inspect(driver, session, databases);
                if (progress !== undefined) {
                  // Resumption: the live state is compared with the progress row, not the tip.
                } else if (history.lastId === 0) {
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
                if (progress === undefined) {
                  yield* verifyApplied(actual, history.tip, "the last applied migration");
                }
                const next = nextMigration(run, migrations, history.lastId);
                if (progress !== undefined) {
                  const span = `${committedRange(progress.statementsDone)} of ${progress.statementsTotal}`;
                  if (next?.id !== progress.id) {
                    return yield* fail(
                      down
                        ? `The rollback of migration ${progress.id} is unfinished (${span}); supply its file to down to complete it`
                        : `Migration ${progress.id} is partly applied (${span}); supply its file to apply to complete it`,
                    );
                  }
                  if (next.sha256 !== progress.sha256) {
                    return yield* fail(
                      `Migration ${progress.id} was partly applied from a different file; restore the file with checksum ${progress.sha256}`,
                    );
                  }
                }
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
                const statements = yield* driver.script.checkScript(sql);
                if (!tablesReady) {
                  yield* createTables(session, driver.history);
                  tablesReady = true;
                }
                const id = next.id;
                const total = statements.length;
                let from = 0;
                if (progress === undefined) {
                  yield* startProgress(session, next, direction, total, stateOf(actual));
                } else {
                  const done = progress.statementsDone;
                  if (total !== progress.statementsTotal) {
                    return yield* fail("Unrecognized migration-progress row");
                  }
                  from = done;
                  // After the last statement, only the verification below remains: it runs again
                  // on the live state (a failed one may have been fixed since).
                  if (done < total || !(down || id === lastId)) {
                    const following = statements[done];
                    const decision = resumption(
                      progress.state,
                      stateOf(actual),
                      following && driver.script.statementTargets(following.sql, parsed.database),
                    );
                    if (decision.kind === "differs") {
                      return yield* fail(differsMessage(id, done, total, decision.entries, down));
                    }
                    if (decision.kind === "statement") {
                      // Statement `done + 1` took effect; only its progress update was lost.
                      from = done + 1;
                      yield* updateProgress(session, id, from, stateOf(actual));
                    }
                  }
                }
                const runHook = (point: "after" | "before", statement: number) =>
                  Effect.gen(function* () {
                    const event = { migrationId: id, point, statement };
                    if (yield* Effect.promise(async () => hook(event))) {
                      yield* endConnection(session);
                    }
                  });
                let state = actual;
                for (const statement of statements.slice(from)) {
                  yield* runHook("before", statement.number);
                  yield* Effect.tryPromise({
                    catch: (cause) => cause,
                    try: () => session.query(statement.sql),
                  }).pipe(
                    Effect.catch((cause) =>
                      Effect.gen(function* () {
                        const guards = statements.slice(0, statement.number - 1);
                        if (
                          statement.guard !== undefined &&
                          checkViolated(cause, driver.profile.guard.violationErrno) &&
                          guards.every((earlier) => earlier.guard !== undefined)
                        ) {
                          // Decision 4: a failed guard aborts the migration before any effect.
                          for (const { guard } of guards) {
                            yield* Effect.tryPromise({
                              catch: (dropCause) =>
                                new MysqlExecutionError({
                                  message: `Drop the guard ${guard!.constraint}: ${describeCause(dropCause)}`,
                                }),
                              try: () =>
                                session.query(
                                  `ALTER TABLE ${guard!.table} DROP ${driver.profile.guard.drop === "dropCheck" ? "CHECK" : "CONSTRAINT"} ${guard!.constraint}`,
                                ),
                            });
                          }
                          yield* deleteProgress(session, id);
                          return yield* fail(
                            `drop_if_empty: \`${statement.guard.table.replaceAll("`", "")}\` contains data. Nothing was applied`,
                          );
                        }
                        const error = new MysqlExecutionError({
                          message: statementMessage(down, id, statement, total, cause),
                          migrationId: id,
                          statementCount: total,
                          statementNumber: statement.number,
                        });
                        yield* Effect.ignore(recordProgressError(session, id, error.message));
                        return yield* Effect.fail(error);
                      }),
                    ),
                  );
                  yield* runHook("after", statement.number);
                  state = yield* inspect(driver, session, databases);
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
                yield* finishMigration(
                  session,
                  direction,
                  next,
                  stateOf(verified),
                  serverVersion,
                  driver.profile.dialect.name,
                );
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
          message: redact(driver, withCommitted(error.message, appliedIds), target),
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

/**
 * The executor of a driver profile (ADR 0012 Decision 4): its dialect name, target scheme,
 * version check, session, system databases, introspection and fingerprint statements, and the
 * trivia of its script protocol. Executors share no state.
 */
export const mysqlExecutor = (
  profile: MysqlDriverProfile,
): MigrationExecutor<MysqlExecutionError> & {
  readonly rollback: MigrationExecutor<MysqlExecutionError>["apply"];
} => {
  const driver: Driver = {
    history: { dialect: profile.dialect.name, introspection: profile.introspection },
    profile,
    script: scriptProtocol(profile.trivia),
  };
  return {
    apply: (target, migrations, desired, verifySchema, checkpoint) =>
      runMigrations(driver, "up", target, migrations, desired, verifySchema, checkpoint),
    checkpoint: checkpointOf(driver),
    dialect: profile.dialect.name,
    rollback: (target, migrations, desired, verifySchema, checkpoint) =>
      runMigrations(driver, "down", target, migrations, desired, verifySchema, checkpoint),
  };
};

const mysqlInstance = mysqlExecutor(mysqlProfile);

/** The MySQL 8.4 executor: `mysqlExecutor(mysqlProfile)`. */
export const executor: MigrationExecutor<MysqlExecutionError> = mysqlInstance;

export const applyMigrations: MigrationExecutor<MysqlExecutionError>["apply"] = mysqlInstance.apply;

export const rollbackMigration: MigrationExecutor<MysqlExecutionError>["apply"] =
  mysqlInstance.rollback;
