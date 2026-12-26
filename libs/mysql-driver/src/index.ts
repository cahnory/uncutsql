// The MySQL 8.4 LTS driver (ADR 0010): the migration executor. `apply` and `rollback` follow the
// PostgreSQL driver's loop with Decision 7's differences: a session-level GET_LOCK held for the
// whole run, and each file run statement by statement with a progress row. `adopt`, `compact` and
// `extract` are not exported. This entry point exposes no mysql2 type.

import { Effect } from "effect";

import { continuesRun, migrationRun, nextMigration } from "@uncutsql/core";
import type {
  DatabaseExternals,
  DatabaseSchema,
  ExecutionOptions,
  ExecutionResult,
  ExecutorCapabilities,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";

import { catalogFingerprint, fingerprintDifferences } from "./catalog.ts";
import { ConnectionOpener } from "./connection-opener.ts";
import {
  checkNameCase,
  foldConnectionName,
  parseTarget,
  readConnectionIdentity,
  redactMessageOf,
  setUpSession,
  verifyServerVersion,
} from "./connection.ts";
import type { MysqlConnection, MysqlSession, MysqlTarget } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import { checkPendingExternals, checkRepeatExternals, downExternals } from "./externals.ts";
import type { ExternalCheckOptions } from "./externals.ts";
import { GroupHook } from "./group-hook.ts";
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
  updateProgressInGroup,
  validateProgressUpdateInGroup,
} from "./history.ts";
import type { HistoryRules, HistoryState, LiveState } from "./history.ts";
import { StatementHook } from "./hook.ts";
import { inspectDatabase } from "./inspect.ts";
import type { LiveSchema } from "./inspect.ts";
import { externalCheckOptions, mysqlProfile } from "./profile.ts";
import type { MysqlDriverProfile } from "./profile.ts";
import { differsMessage, interiorMessage, stepResumption } from "./progress.ts";
import { excerpt, scriptProtocol } from "./script.ts";
import type { ScriptClassifier, ScriptProtocol, ScriptStatement } from "./script.ts";
import {
  capabilityOf,
  executableStepsRefusal,
  isConnectionEnded,
  isUnknownOutcome,
  runGroup,
  splitSteps,
  stepBoundary,
} from "./steps.ts";
import type { InternalStepCapability, StepMetadata } from "./steps.ts";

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
export type { CatalogFingerprint, FingerprintQueries, FingerprintQuery } from "./catalog.ts";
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
export type { ScriptGuard, ScriptStatement } from "./script.ts";

const reservedPrefix = "__uncutsql_";

const fail = (message: string) => Effect.fail(new MysqlExecutionError({ message }));

const environmentPassword = (variable: string): readonly string[] => {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.[variable];
  return value === undefined || value === "" ? [] : [value];
};

/** A profile with the values derived from it once per executor. */
interface Driver {
  readonly capability: InternalStepCapability;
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

/** The external table database and table names of one externals value, by the declared-name conventions; absent externals add no identities. */
const externalTableNames = (externals: DatabaseExternals | undefined): string[] =>
  (externals?.tables ?? []).flatMap((table) => [
    ...(table.identity.schema === undefined ? [] : [table.identity.schema]),
    table.name,
  ]);

/**
 * The names the `lower_case_table_names=1` case rule checks: the managed declarations plus the
 * external table database and table names of the desired model and of every supplied migration's
 * reliance declarations — its up `externals` and its sql down `down.externals` — by the same
 * conventions. Absent externals keep their existing meaning (rely on everything) and add no
 * identities. External names are not managed declarations, so `declaredNames` and `reservedNames`
 * keep their managed-only inputs; this input exists so an uppercase external or reliance identity
 * cannot bypass the case rule before lockName/GET_LOCK.
 */
const caseCheckedNames = (
  model: DatabaseSchema,
  migrations: readonly MigrationSource[],
): string[] => [
  ...declaredNames(model),
  ...externalTableNames(model.externals),
  ...migrations.flatMap((migration) => [
    ...externalTableNames(migration.externals),
    ...("sql" in migration.down ? externalTableNames(migration.down.externals) : []),
  ]),
];

/** Whether an externals value carries any object at all. */
const hasExternals = (externals: DatabaseExternals | undefined): boolean =>
  externals !== undefined &&
  [externals.enums, externals.extensions, externals.functions, externals.tables].some(
    (entries) => entries !== undefined && entries.length > 0,
  );

/**
 * Whether the run's inputs carry externals anywhere the active profile would have to check:
 * the desired model, a source's up reliance, or a source's down reliance.
 */
const carriesExternals = (
  desired: DatabaseSchema,
  migrations: readonly MigrationSource[],
): boolean =>
  hasExternals(desired.externals) ||
  migrations.some(
    (migration) =>
      hasExternals(migration.externals) ||
      ("sql" in migration.down && hasExternals(migration.down.externals)),
  );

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
    // The internal seam: pure tests provide a statement-recording fake connection.
    const open = yield* ConnectionOpener;
    return yield* Effect.acquireUseRelease(
      open(parsed, profile.session),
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
  options: ExecutionOptions = {},
): Effect.Effect<ExecutionResult, MysqlExecutionError, RV> =>
  Effect.gen(function* () {
    if (reservedNames(desired)) {
      return yield* fail(
        `This executor reserves names starting with ${reservedPrefix}, including __uncutsql_migrations and __uncutsql_progress`,
      );
    }
    const down = direction === "down";
    const run = migrationRun(direction, migrations, start);
    if (!run) {
      return yield* fail("Invalid migration IDs, SQL or checksums");
    }
    if (driver.profile.externalTables === undefined && carriesExternals(desired, migrations)) {
      // A profile without the externalTables capability refuses before connecting: external
      // support must never leak through a shared executor.
      return yield* fail(
        `External objects are not supported by the ${driver.profile.dialect.name} driver profile`,
      );
    }
    const { lastId } = run;
    const hook = yield* StatementHook;
    const groupHook = yield* GroupHook;
    const appliedIds: number[] = [];
    let currentId: number | undefined;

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
            if (!preflighted) {
              preflighted = true;
              if (externalOptions !== undefined && next !== undefined) {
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
                } else if (down) {
                  const relied = downExternals(next);
                  yield* checkRepeatExternals(
                    session,
                    "down",
                    relied,
                    { externals: relied, id: next.id },
                    externalOptions,
                  );
                } else {
                  yield* checkRepeatExternals(
                    session,
                    "up",
                    desired.externals,
                    { externals: next.externals, id: next.id },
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
                  "Refusing to apply to a nonempty database without migration history; apply to an empty database (adopt is not available for MySQL)",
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
            const capability = driver.capability;
            const classify: ScriptClassifier<StepMetadata> | undefined = capability.allowed
              ? (statement, intrinsic) =>
                  intrinsic === undefined ? capability.classify(statement) : { kind: intrinsic }
              : undefined;
            const classified = yield* driver.script.checkScriptInternal<StepMetadata>(
              sql,
              classify,
            );
            const steps = splitSteps(classified);
            const stepRefusal = executableStepsRefusal(steps);
            if (stepRefusal !== undefined) {
              return yield* fail(`Invalid migration script: ${stepRefusal}`);
            }
            const statements = classified.map(({ statement }) => statement);
            if (externalOptions !== undefined) {
              // ADR 0038 Decision 3, adapted to MySQL's per-statement commits: the repeat check
              // runs after the script is selected and checked, and before any history or
              // progress table creation, progress write or statement. It attributes to this
              // migration alone, with wording that does not claim nothing was applied.
              if (down) {
                const relied = downExternals(next);
                yield* checkRepeatExternals(
                  session,
                  "down",
                  relied,
                  { externals: relied, id: next.id },
                  externalOptions,
                );
              } else {
                yield* checkRepeatExternals(
                  session,
                  "up",
                  desired.externals,
                  { externals: next.externals, id: next.id },
                  externalOptions,
                );
              }
            }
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
              const boundary = stepBoundary(steps, done);
              if (boundary.kind === "invalid") {
                return yield* fail("Unrecognized migration-progress row");
              }
              if (boundary.kind === "interior") {
                return yield* fail(
                  interiorMessage(id, done, total, boundary.step.first, boundary.step.last, down),
                );
              }
              // After the last statement, only the verification below remains: it runs again
              // on the live state (a failed one may have been fixed since).
              if (done < total || !(down || id === lastId)) {
                const resumable = stepResumption(
                  progress.state,
                  stateOf(actual),
                  steps,
                  done,
                  (statement) => driver.script.statementTargets(statement.sql, parsed.database),
                );
                if (resumable.kind === "invalid") {
                  return yield* fail("Unrecognized migration-progress row");
                }
                if (resumable.kind === "interior") {
                  return yield* fail(
                    interiorMessage(id, done, total, resumable.first, resumable.last, down),
                  );
                }
                const decision = resumable.decision;
                if (decision.kind === "differs") {
                  return yield* fail(differsMessage(id, done, total, decision.entries, down));
                }
                from = resumable.from;
                if (decision.kind === "statement") {
                  // Only a following DDL singleton can take ADR0010 case 2's lost-progress path.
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
            const runGroupStatementHook = (point: "after" | "before", statement: number) =>
              Effect.tryPromise({
                catch: (cause) => cause,
                try: async () => {
                  if (await hook({ migrationId: id, point, statement })) {
                    await session.close().catch(() => undefined);
                  }
                },
              });
            let state = actual;
            for (const step of steps) {
              if (step.last <= from) {
                continue;
              }
              if (step.kind === "group") {
                if (from >= step.first) {
                  return yield* fail(interiorMessage(id, from, total, step.first, step.last, down));
                }
                const runGroupHook = (point: "afterCommit" | "beforeCommit") =>
                  Effect.tryPromise({
                    catch: (cause) => cause,
                    try: async () =>
                      groupHook({
                        firstStatement: step.first,
                        lastStatement: step.last,
                        migrationId: id,
                        point,
                      }),
                  });
                state = yield* runGroup({
                  afterCommit: () => runGroupHook("afterCommit"),
                  afterStatement: (statement) => runGroupStatementHook("after", statement.number),
                  beforeCommit: () => runGroupHook("beforeCommit"),
                  beforeStatement: (statement) => runGroupStatementHook("before", statement.number),
                  connection: session,
                  down,
                  group: step,
                  inspect: () => inspect(driver, session, databases),
                  migrationId: id,
                  recordError: (message) =>
                    recordProgressError(session, id, redact(driver, message, target)),
                  statementCount: total,
                  stateOf,
                  updateProgress: (done, live) => updateProgressInGroup(session, id, done, live),
                  validateProgressUpdate: () => validateProgressUpdateInGroup(session),
                });
                continue;
              }
              if (step.kind !== "ddl") {
                continue;
              }
              const statement = step.statements[0]!.statement;
              if (statement.number <= from) {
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
        });
        // The wait is interruptible (ADR 0039 Decision 3): closing or destroying the connection
        // releases a lock that an interruption would separate from `releaseLock`.
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(
            restore(
              acquireLock(session, parsed.database, lock, driver.profile.lock, options.onLockWait),
            ),
            () => {
              let connectionEnded = false;
              return Effect.ensuring(
                restore(underLock).pipe(
                  Effect.tapError((error) =>
                    Effect.sync(() => {
                      if (isUnknownOutcome(error) || isConnectionEnded(error)) {
                        connectionEnded = true;
                      }
                    }),
                  ),
                ),
                Effect.suspend(() => (connectionEnded ? Effect.void : releaseLock(session, lock))),
              );
            },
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
    capability: capabilityOf(profile),
    history: { dialect: profile.dialect.name, introspection: profile.introspection },
    profile,
    script: scriptProtocol(profile.trivia),
  };
  return {
    apply: (target, migrations, desired, verifySchema, checkpoint, options) =>
      runMigrations(driver, "up", target, migrations, desired, verifySchema, checkpoint, options),
    checkpoint: checkpointOf(driver),
    dialect: profile.dialect.name,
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
