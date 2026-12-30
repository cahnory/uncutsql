// What the executor operations share: the driver record, error redaction, the connection, the live
// inspection and the checks of a run's inputs that need no database.
import { Effect } from "effect";

import type { DatabaseExternals, DatabaseSchema, MigrationSource } from "@uncutsql/core";

import { catalogFingerprint } from "./catalog.ts";
import {
  openConnection,
  parseTarget,
  redactMessageOf,
  setUpSession,
  verifyServerVersion,
} from "./connection.ts";
import type { MysqlConnection, MysqlSession, MysqlTarget } from "./connection.ts";
import { MysqlExecutionError } from "./error.ts";
import type { HistoryRules, LiveState } from "./history.ts";
import { inspectDatabase } from "./inspect.ts";
import type { MysqlDriverProfile } from "./profile.ts";
import type { ScriptProtocol } from "./script.ts";

const reservedPrefix = "__uncutsql_";

export const fail = (message: string) => Effect.fail(new MysqlExecutionError({ message }));

const environmentPassword = (variable: string): readonly string[] => {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env?.[variable];
  return value === undefined || value === "" ? [] : [value];
};

/** A profile with the values derived from it once per executor. */
export interface Driver {
  readonly history: HistoryRules;
  readonly profile: MysqlDriverProfile;
  readonly script: ScriptProtocol;
}

export const redact = (driver: Driver, message: string, target: string) =>
  redactMessageOf(
    driver.profile.targetScheme,
    message,
    target,
    environmentPassword(driver.profile.passwordVariable),
  );

/** A failure of `adopt` or `compact` with the passwords of `urls` removed from its message. */
export const redactedError = <E>(
  driver: Driver,
  error: E,
  urls: readonly (string | undefined)[],
): E | MysqlExecutionError => {
  if (!(error instanceof MysqlExecutionError)) {
    return error;
  }
  const { message, migrationId, statementCount, statementNumber } = error;
  return new MysqlExecutionError({
    message: urls.reduce<string>(
      (redacted, url) => (url === undefined ? redacted : redact(driver, redacted, url)),
      message,
    ),
    ...(migrationId === undefined ? {} : { migrationId }),
    ...(statementNumber === undefined ? {} : { statementNumber }),
    ...(statementCount === undefined ? {} : { statementCount }),
  });
};

export const databaseNames = (model: DatabaseSchema): string[] =>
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
 * The names the `lower_case_table_names=1` case rule checks before the lock: the managed
 * declarations plus the external table names of the desired model and of every migration's up and
 * sql down reliance (ADR 0065 Decision 10.4). Absent externals add none.
 */
export const caseCheckedNames = (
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
 * Whether the run's inputs carry externals anywhere the active profile would have to check: the
 * desired (or locked) externals, a source's up reliance, or a source's down reliance.
 */
export const carriesExternals = (
  externals: DatabaseExternals | undefined,
  migrations: readonly MigrationSource[],
): boolean =>
  hasExternals(externals) ||
  migrations.some(
    (migration) =>
      hasExternals(migration.externals) ||
      ("sql" in migration.down && hasExternals(migration.down.externals)),
  );

/** Refuses a desired model that uses a name of the executor's prefix. */
export const checkReservedNames = (
  model: DatabaseSchema,
): Effect.Effect<void, MysqlExecutionError> =>
  [
    ...declaredNames(model),
    ...model.tables.flatMap((table) => (table.indexes ?? []).map((index) => index.name)),
  ].some((name) => name.toLowerCase().startsWith(reservedPrefix))
    ? fail(
        `This executor reserves names starting with ${reservedPrefix}, including __uncutsql_migrations and __uncutsql_progress`,
      )
    : Effect.void;

/** The refusal of inputs with externals under a profile without the `externalTables` capability. */
export const externalsNotSupported = (driver: Driver) =>
  fail(`External objects are not supported by the ${driver.profile.dialect.name} driver profile`);

/** The canonical live model and the catalog fingerprint of the connection's and `databases`. */
export const inspect = (driver: Driver, session: MysqlSession, databases: readonly string[]) =>
  Effect.gen(function* () {
    const live = yield* inspectDatabase(session, databases, driver.profile.introspection);
    const fingerprint = yield* catalogFingerprint(session, databases, driver.profile.fingerprint);
    return { fingerprint, live };
  });

export type Inspection = Effect.Success<ReturnType<typeof inspect>>;

export const stateOf = (inspection: Inspection): LiveState => ({
  fingerprint: inspection.fingerprint,
  snapshot: inspection.live.schema,
});

/** One driver connection on `target`, set up and version-checked, closed afterwards. */
export const withConnection = <A, E, R>(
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
