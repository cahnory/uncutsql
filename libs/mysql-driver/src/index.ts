// The MySQL 8.4 LTS driver (ADR 0010): the migration executor. `apply` and `rollback` follow the
// PostgreSQL driver's loop with Decision 7's differences: a session-level GET_LOCK held for the
// whole run, and each file run step by step with a progress row: a statement, or a transaction
// group of data statements (ADR 0065 Decision 4). `extract` reads one snapshot without the lock
// (Decision 11) and `adopt` follows Decision 12. `compact` is not exported. This entry point
// exposes no mysql2 type.

import { Effect } from "effect";

import { continuesRun, formatExtractOmissions, migrationRun, nextMigration } from "@uncutsql/core";
import type {
  DatabaseSchema,
  ExecutionOptions,
  ExecutionResult,
  ExecutorCapabilities,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";

import { defaultDatabase, fingerprintDifferences } from "./catalog.ts";
import type { CatalogFingerprint, ExtractCatalogQueries, MysqlReplayQueries } from "./catalog.ts";
import { checkNameCase, foldConnectionName, readConnectionIdentity } from "./connection.ts";
import type { MysqlConnection } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import {
  carriesExternals,
  caseCheckedNames,
  checkReservedNames,
  databaseNames,
  externalsNotSupported,
  fail,
  inspect,
  redact,
  stateOf,
  withConnection,
} from "./execution.ts";
import type { Driver, Inspection } from "./execution.ts";
import { checkPendingExternals, checkRepeatExternals, downExternals } from "./externals.ts";
import type { ExternalCheckOptions } from "./externals.ts";
import { extractSchema } from "./extract.ts";
import {
  acquireLock,
  acquireLockWithin,
  createTables,
  deleteProgress,
  finishMigration,
  lockName,
  readHistory,
  readProgress,
  recordHistory,
  recordProgressError,
  releaseLock,
  startProgress,
  updateProgress,
  updateProgressInGroup,
} from "./history.ts";
import type { HistoryState } from "./history.ts";
import { StatementHook } from "./hook.ts";
import { inspectForExtract, query, text } from "./inspect.ts";
import type { LiveSchema } from "./inspect.ts";
import { unsupportedOmission } from "./omissions.ts";
import { externalCheckOptions, mysqlProfile } from "./profile.ts";
import type { MysqlDriverProfile } from "./profile.ts";
import { differsMessage, resumption } from "./progress.ts";
import {
  checkPrefix,
  replayScripts,
  replaySupplied,
  withReplayDatabase,
  withSuppliedDatabase,
} from "./replay.ts";
import { excerpt, scriptProtocol } from "./script.ts";
import type { ScriptStatement } from "./script.ts";
import { committedRange, endsStep, runGroup, splitSteps } from "./steps.ts";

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
export type { MysqlSession, MysqlTarget, MysqlTargetRules } from "./connection.ts";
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
export type {
  CatalogFingerprint,
  ExtractCatalogQueries,
  FingerprintQueries,
  FingerprintQuery,
  MysqlReplayQueries,
} from "./catalog.ts";
export { mysqlProfile } from "./profile.ts";
export type {
  MysqlDriverDialect,
  MysqlDriverProfile,
  MysqlGuardRules,
  MysqlLockRules,
} from "./profile.ts";
// The catalog-query capability type `MysqlDriverProfile.externalTables` reaches, re-exported per
// the declaration-consumer convention so a custom profile can declare it. Type only: no runtime
// checker export.
export type { ExternalCatalogQueries } from "./externals.ts";
export { checkScript, splitScript } from "./script.ts";
export type { ScriptGuard, ScriptStatement, ScriptWrite } from "./script.ts";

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

const extractOf =
  (
    driver: Driver,
    queries: ExtractCatalogQueries,
  ): NonNullable<MigrationExecutor<MysqlExecutionError>["extract"]> =>
  (target, options) =>
    withConnection(driver, target, (session) => {
      const run = (sql: string, label: string) =>
        Effect.tryPromise({
          catch: (cause) =>
            new MysqlExecutionError({ message: `${label}: ${describeCause(cause)}` }),
          try: () => session.query(sql),
        });
      // MySQL ignores `WITH CONSISTENT SNAPSHOT` below REPEATABLE READ.
      return Effect.andThen(
        run("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", "Set the isolation level"),
        Effect.acquireUseRelease(
          run("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY", "Start the snapshot"),
          () => extractSchema(session, driver.profile, queries, options),
          // Nothing is written, so ending the transaction by rollback loses nothing.
          () => Effect.ignore(run("ROLLBACK", "End the snapshot")),
        ),
      );
    }).pipe(
      Effect.mapError(
        (error) => new MysqlExecutionError({ message: redact(driver, error.message, target) }),
      ),
    );

/** One line per catalog entry of `live` that differs from the replayed `expected` state. */
const differenceLines = (
  live: CatalogFingerprint,
  expected: CatalogFingerprint,
): readonly string[] =>
  fingerprintDifferences(live, expected).map((entry) => {
    const kind =
      live[entry] === undefined
        ? "missing"
        : expected[entry] === undefined
          ? "unexpected"
          : "changed";
    return `  ${kind} ${entry.replace(`${defaultDatabase}.`, "")}`;
  });

const nothingWritten = "Nothing was written to the target database.";

/** The charset note of a failed comparison, when the two databases have different defaults. */
const defaultsNote = (
  replay: Readonly<Record<string, unknown>> | undefined,
  target: Readonly<Record<string, unknown>> | undefined,
): readonly string[] => {
  const pair = (row: typeof replay) => `${text(row?.["charset"])}/${text(row?.["coll"])}`;
  return pair(replay) === pair(target)
    ? []
    : [`The replay database defaults to ${pair(replay)} and the target to ${pair(target)}`];
};

/**
 * ADR 0065 Decision 12: replays `prefix` in a temporary or the supplied database, compares the target with its last
 * snapshot by model then fingerprint, and writes one history row per migration in one transaction.
 * Under the migration lock throughout.
 */
const adoptOf =
  (
    driver: Driver,
    queries: MysqlReplayQueries,
  ): NonNullable<MigrationExecutor<MysqlExecutionError>["adopt"]> =>
  (target, prefix, verifySchema, desired, options = {}) =>
    Effect.gen(function* () {
      const { externals, replayDatabase } = options;
      const scripts = yield* checkPrefix(
        driver,
        prefix,
        replayDatabase === undefined
          ? undefined
          : (externals?.tables ?? []).flatMap(({ identity }) => identity.schema ?? []),
      );
      if (desired !== undefined) {
        yield* checkReservedNames(desired);
      }
      if (
        driver.profile.externalTables === undefined &&
        carriesExternals(externals ?? desired?.externals, prefix)
      ) {
        return yield* externalsNotSupported(driver);
      }
      return yield* withConnection(driver, target, (session, parsed, serverVersion) =>
        Effect.gen(function* () {
          const identity = yield* readConnectionIdentity(session, parsed);
          const { lowerCaseTableNames } = identity;
          if (desired !== undefined) {
            yield* checkNameCase(lowerCaseTableNames, caseCheckedNames(desired, prefix));
          }
          const underLock = Effect.gen(function* () {
            // Before the replay, so that a tracked database fails early.
            const history = yield* readHistory(session, false, driver.history);
            if (history.lastId !== 0) {
              return yield* fail(
                "Database already has UncutSQL migration history (__uncutsql_migrations); run apply instead of adopt",
              );
            }
            if ((yield* readProgress(session, driver.history)) !== undefined) {
              return yield* fail(
                "Database has an unfinished migration (__uncutsql_progress); run apply instead of adopt",
              );
            }
            const externalOptions = externalCheckOptions(driver.profile, identity);
            if (externalOptions !== undefined && externals?.tables?.length) {
              yield* checkRepeatExternals(session, "up", externals, undefined, externalOptions);
            }
            const replay = (connection: MysqlConnection, version: string) =>
              Effect.gen(function* () {
                const snapshots =
                  replayDatabase === undefined
                    ? yield* replayScripts(driver, connection, scripts, nothingWritten)
                    : yield* replaySupplied(
                        driver,
                        queries,
                        connection,
                        scripts,
                        externals,
                        nothingWritten,
                      );
                const [defaults] = yield* query(
                  connection,
                  queries.databaseDefaults(),
                  "Read the replay database's charset",
                );
                return { defaults, snapshots, version };
              });
            const replayed = yield* replayDatabase === undefined
              ? withReplayDatabase(
                  driver,
                  queries,
                  { database: parsed.database, lowerCaseTableNames, session, url: target },
                  replay,
                )
              : withSuppliedDatabase(driver, queries, replayDatabase, replay);
            // `checkPrefix` refused an empty prefix.
            const tip = replayed.snapshots.at(-1)!;
            const { defaults, schema } = tip.inspection.live;
            if (desired !== undefined) {
              const expected = yield* driver.profile.dialect
                .canonicalDatabaseSchema(desired, defaults)
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new MysqlExecutionError({
                        message: `Invalid desired model: ${describeCause(cause)}`,
                      }),
                  ),
                );
              yield* verifySchema(schema, expected);
            }
            const databases = databaseNames(schema);
            const { refusals } = yield* inspectForExtract(
              session,
              databases,
              driver.profile.introspection,
            );
            if (refusals.length) {
              return yield* fail(
                [
                  "Cannot adopt: the managed databases hold objects UncutSQL cannot manage:",
                  ...formatExtractOmissions(refusals.map(unsupportedOmission)),
                  "Drop them or move them to another database, then run adopt again.",
                ].join("\n"),
              );
            }
            const live = yield* inspect(driver, session, databases);
            const [targetDefaults] = yield* query(
              session,
              queries.databaseDefaults(),
              "Read the target database's charset",
            );
            const note = defaultsNote(replayed.defaults, targetDefaults);
            yield* verifySchema(live.live.schema, schema).pipe(
              Effect.mapError((error) =>
                note.length
                  ? new MysqlExecutionError({ message: [error.message, ...note].join("\n") })
                  : error,
              ),
            );
            const lines = differenceLines(live.fingerprint, tip.inspection.fingerprint);
            if (lines.length) {
              const servers =
                replayed.version === serverVersion
                  ? []
                  : [
                      `The replay server runs MySQL ${replayed.version} and the target MySQL ${serverVersion}: different servers can write catalog text differently without a schema change`,
                    ];
              return yield* fail(
                [
                  `Database differs from migration ${tip.migration.id}:`,
                  ...lines,
                  ...servers,
                  ...note,
                ].join("\n"),
              );
            }
            yield* createTables(session, driver.history);
            yield* recordHistory(
              session,
              [
                ...replayed.snapshots.slice(0, -1).map(({ inspection, migration }) => ({
                  migration,
                  serverVersion: replayed.version,
                  state: stateOf(inspection),
                })),
                { migration: tip.migration, serverVersion, state: stateOf(live) },
              ],
              driver.profile.dialect.name,
            );
          });
          const lock = lockName(parsed.database, lowerCaseTableNames);
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.flatMap(
              restore(acquireLockWithin(session, parsed.database, lock, driver.profile.lock)),
              () => Effect.ensuring(restore(underLock), releaseLock(session, lock)),
            ),
          );
        }),
      );
    }).pipe(
      Effect.mapError((error) =>
        error instanceof MysqlExecutionError
          ? new MysqlExecutionError({
              message:
                options.replayDatabase === undefined
                  ? redact(driver, error.message, target)
                  : redact(driver, redact(driver, error.message, target), options.replayDatabase),
              ...(error.migrationId === undefined ? {} : { migrationId: error.migrationId }),
              ...(error.statementNumber === undefined
                ? {}
                : { statementNumber: error.statementNumber }),
              ...(error.statementCount === undefined
                ? {}
                : { statementCount: error.statementCount }),
            })
          : error,
      ),
    );

/**
 * Checks the externals `migration` runs against in `direction` (the desired ones up, its own
 * down externals for a rollback), attributed to it alone.
 */
const checkMigrationExternals = (
  session: MysqlConnection,
  direction: "down" | "up",
  desired: DatabaseSchema,
  migration: MigrationSource,
  options: ExternalCheckOptions,
) => {
  const relied = direction === "down" ? downExternals(migration) : migration.externals;
  return checkRepeatExternals(
    session,
    direction,
    direction === "down" ? relied : desired.externals,
    { externals: relied, id: migration.id },
    options,
  );
};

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
  options: ExecutionOptions = {},
): Effect.Effect<ExecutionResult, MysqlExecutionError, RV> =>
  Effect.gen(function* () {
    yield* checkReservedNames(desired);
    const down = direction === "down";
    const run = migrationRun(direction, migrations, start);
    if (!run) {
      return yield* fail("Invalid migration IDs, SQL or checksums");
    }
    if (
      driver.profile.externalTables === undefined &&
      carriesExternals(desired.externals, migrations)
    ) {
      // A profile without the externalTables capability refuses before connecting: external
      // support must never leak through a shared executor.
      return yield* externalsNotSupported(driver);
    }
    const { lastId } = run;
    const hook = yield* StatementHook;
    const appliedIds: number[] = [];
    let currentId: number | undefined;
    // Set when a group's outcome is unknown: the connection is closed, and nothing more runs on it.
    let abandoned = false;

    const verifyDesired = (live: LiveSchema) =>
      Effect.gen(function* () {
        const expected = yield* driver.profile.dialect
          .canonicalDatabaseSchema(desired, live.defaults)
          .pipe(
            Effect.mapError(
              (cause) =>
                new MysqlExecutionError({
                  message: `Invalid desired model: ${describeCause(cause)}`,
                }),
            ),
          );
        yield* verifySchema(live.schema, expected, "desired");
      });

    return yield* withConnection(driver, target, (session, parsed, serverVersion) =>
      Effect.gen(function* () {
        const identity = yield* readConnectionIdentity(session, parsed);
        const lowerCaseTableNames = identity.lowerCaseTableNames;
        yield* checkNameCase(lowerCaseTableNames, caseCheckedNames(desired, migrations));
        const fold = (name: string) => foldConnectionName(name, lowerCaseTableNames);
        const externalOptions: ExternalCheckOptions | undefined = externalCheckOptions(
          driver.profile,
          identity,
        );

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
        const underLock = Effect.gen(function* () {
          let tablesReady = false;
          let preflighted = false;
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
            // Decisions 3 and 5: a partial migration is completed in its own direction only.
            // This validation runs before any external preflight, so a required resumption
            // refusal is never masked by an external mismatch.
            if (progress !== undefined) {
              const { id: partial, statementsDone: done, statementsTotal: total } = progress;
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
            // The next migration is selected, and the resumption ID and checksum validated,
            // before any external preflight: the preflight attributes to the migration the run
            // would actually run or resume, never to a wrong one.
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
            // Whether this iteration's externals are checked by the preflight below.
            let preflightRan = false;
            if (!preflighted) {
              preflighted = true;
              if (externalOptions !== undefined && next !== undefined) {
                preflightRan = true;
                // ADR 0038 Decision 2: the locked preflight, after the SELECT-only history,
                // progress and validation reads and before any history or progress table
                // creation or migration SQL. A genuinely fresh run (no prior progress or DDL)
                // keeps the range attribution and fresh headers; any prior progress or DDL uses
                // single-migration attribution and truthful non-fresh wording, attributed to the
                // migration about to run with the appropriate currentId.
                currentId = next.id;
                if (!down && history.lastId === 0 && progress === undefined) {
                  const pending = migrations.slice(migrations.indexOf(next));
                  yield* checkPendingExternals(session, desired, pending, externalOptions);
                } else {
                  yield* checkMigrationExternals(
                    session,
                    direction,
                    desired,
                    next,
                    externalOptions,
                  );
                }
                currentId = undefined;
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
                  driver.profile.replay === undefined
                    ? "Refusing to apply to a nonempty database without migration history; apply to an empty database (this driver does not support adopt)"
                    : "Refusing to apply to a nonempty database without migration history. Use adopt <database> <migration-number> to verify it and initialize its history, or apply to an empty database.",
                );
              }
              const existing = new Set([fold(parsed.database), ...databaseNames(schema).map(fold)]);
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
            if (!next) {
              if (!down) {
                if (externalOptions !== undefined) {
                  // A run with nothing pending rechecks the desired externals before verifying,
                  // with the truthful repeat wording rather than the fresh preflight's.
                  yield* checkRepeatExternals(
                    session,
                    "up",
                    desired.externals,
                    undefined,
                    externalOptions,
                  );
                }
                yield* verifyDesired(actual.live);
              }
              return { done: true, id: history.lastId } as const;
            }
            currentId = next.id;
            let sql = next.sql;
            if (down) {
              if (!("sql" in next.down)) {
                return yield* fail(`Cannot roll back migration ${next.id}. ${next.down.reason}`);
              }
              sql = next.down.sql;
            }
            const statements = yield* driver.script.checkScript(sql);
            if (externalOptions !== undefined && !preflightRan) {
              // ADR 0038 Decision 3, adapted to MySQL's per-statement commits: the repeat check
              // runs after the script is selected and checked, and before any history or
              // progress table creation, progress write or statement. It attributes to this
              // migration alone, with wording that does not claim nothing was applied. The
              // iteration that ran the preflight has just read these externals.
              yield* checkMigrationExternals(session, direction, desired, next, externalOptions);
            }
            if (!tablesReady) {
              yield* createTables(session, driver.history);
              tablesReady = true;
            }
            const id = next.id;
            const total = statements.length;
            const steps = splitSteps(statements);
            let from = 0;
            if (progress === undefined) {
              yield* startProgress(session, next, direction, total, stateOf(actual));
            } else {
              const done = progress.statementsDone;
              if (total !== progress.statementsTotal || !endsStep(steps, done)) {
                return yield* fail("Unrecognized migration-progress row");
              }
              from = done;
              // After the last statement, only the verification below remains: it runs again
              // on the live state (a failed one may have been fixed since).
              if (done < total || !(down || id === lastId)) {
                // Only a DDL step can have run without its progress update: a group commits
                // with it (ADR 0065 Decision 4.4).
                const following =
                  statements[done]?.write === undefined ? statements[done] : undefined;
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
            for (const step of steps.filter((candidate) => candidate[0].number > from)) {
              const [statement] = step;
              if (statement.write !== undefined) {
                const last = step.at(-1)!.number;
                state = yield* runGroup({
                  abandon: Effect.sync(() => {
                    abandoned = true;
                    session.destroy();
                  }),
                  after: (number) => runHook("after", number),
                  before: (number) => runHook("before", number),
                  connection: session,
                  down,
                  group: step,
                  inspect: inspect(driver, session, databases),
                  migrationId: id,
                  recordError: (message) => recordProgressError(session, id, message),
                  total,
                  updateProgress: (inspection) =>
                    updateProgressInGroup(session, id, last, stateOf(inspection)),
                });
                continue;
              }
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
                      const table = statement.guard.table.replaceAll("`", "");
                      return yield* fail(
                        statement.guard.kind === "drop"
                          ? `drop_if_empty: \`${table}\` contains data. Nothing was applied`
                          : `type change: \`${table}\` has values that the conversion refuses or would alter (${excerpt(statement.sql)}). Nothing was applied`,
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
        });
        // The wait is interruptible (ADR 0039 Decision 3): closing or destroying the connection
        // releases a lock that an interruption would separate from `releaseLock`.
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(
            restore(
              acquireLock(session, parsed.database, lock, driver.profile.lock, options.onLockWait),
            ),
            () =>
              Effect.ensuring(
                restore(underLock),
                Effect.suspend(() => (abandoned ? Effect.void : releaseLock(session, lock))),
              ),
          ),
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
): ExecutorCapabilities<MysqlExecutionError> & {
  readonly rollback: ExecutorCapabilities<MysqlExecutionError>["apply"];
} => {
  const driver: Driver = {
    history: { dialect: profile.dialect.name, introspection: profile.introspection },
    profile,
    script: scriptProtocol(profile.trivia, profile.dataStatements),
  };
  return {
    apply: (target, migrations, desired, verifySchema, checkpoint, options) =>
      runMigrations(driver, "up", target, migrations, desired, verifySchema, checkpoint, options),
    checkpoint: checkpointOf(driver),
    dialect: profile.dialect.name,
    ...(profile.replay === undefined ? {} : { adopt: adoptOf(driver, profile.replay) }),
    ...(profile.extract === undefined ? {} : { extract: extractOf(driver, profile.extract) }),
    rollback: (target, migrations, desired, verifySchema, checkpoint, options) =>
      runMigrations(driver, "down", target, migrations, desired, verifySchema, checkpoint, options),
  };
};

const mysqlInstance = mysqlExecutor(mysqlProfile);

/** The MySQL 8.4 executor: `mysqlExecutor(mysqlProfile)`. */
export const executor: MigrationExecutor<MysqlExecutionError> = {
  ...mysqlInstance,
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  name: "mysql",
};

export const applyMigrations: MigrationExecutor<MysqlExecutionError>["apply"] = mysqlInstance.apply;

export const rollbackMigration: MigrationExecutor<MysqlExecutionError>["apply"] =
  mysqlInstance.rollback;
