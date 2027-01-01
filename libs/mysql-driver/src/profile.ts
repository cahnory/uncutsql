// The driver profile of ADR 0012 Decision 4: the data and rules that `mysqlExecutor(profile)` reads
// instead of MySQL's. Each field is named after what it parameterizes; `mysqlProfile` holds MySQL
// 8.4's values.
import type { Effect } from "effect";

import { canonicalDatabaseSchema } from "@uncutsql/mysql";
import { mysqlTrivia } from "@uncutsql/mysql/tokens";
import type { MysqlTrivia } from "@uncutsql/mysql/tokens";

import {
  mysqlExtractCatalogQueries,
  mysqlFingerprintQueries,
  mysqlReplayQueries,
} from "./catalog.ts";
import type { ExtractCatalogQueries, FingerprintQueries, MysqlReplayQueries } from "./catalog.ts";
import { checkServerVersion, mysqlSessionSettings, mysqlTargetRules } from "./connection.ts";
import type { MysqlConnectionIdentity, MysqlSessionSettings } from "./connection.ts";
import type { MysqlExecutionError } from "./error.ts";
import { mysqlExternalCatalogQueries } from "./externals.ts";
import type { ExternalCatalogQueries, ExternalCheckOptions } from "./externals.ts";
import { mysqlIntrospection } from "./inspect.ts";
import type { MysqlIntrospection } from "./inspect.ts";

/** The dialect an executor serves: its record's name and its canonical form. */
export interface MysqlDriverDialect {
  /**
   * The canonical form of a desired model under the live defaults, compared with the live model
   * (the lowering's `canonicalDatabaseSchema`).
   */
  readonly canonicalDatabaseSchema: typeof canonicalDatabaseSchema;
  /** The dialect record's name: the executor's `dialect` and the history rows' `dialect`. */
  readonly name: string;
}

/** The server's side of a drop guard (ADR 0010 Decision 4). */
export interface MysqlGuardRules {
  /**
   * The statement that removes a guard after a later guard failed: `ALTER TABLE t DROP CHECK name`
   * or `ALTER TABLE t DROP CONSTRAINT name`.
   */
  readonly drop: "dropCheck" | "dropConstraint";
  /** The error number a guard's `ADD CONSTRAINT … CHECK` raises when the table has data. */
  readonly violationErrno: number;
}

/** How a run waits in `GET_LOCK` for a held migration lock (ADR 0039). */
export interface MysqlLockRules {
  /**
   * The wait's `GET_LOCK` timeout in seconds. A negative one waits without a limit; a positive one
   * is issued again each time it passes.
   */
  readonly timeout: number;
  /** The wait's `SELECT`, rewritten so that the session's statement time limit cannot end it. */
  readonly withoutTimeLimit: (select: string) => string;
}

/** The driver profile of ADR 0012 Decision 4. */
export interface MysqlDriverProfile {
  /** Refuses a `VERSION()` outside the supported line. */
  readonly checkServerVersion: (version: string) => Effect.Effect<void, MysqlExecutionError>;
  /** Whether a migration may hold the data statements, run in transaction groups. */
  readonly dataStatements: boolean;
  readonly dialect: MysqlDriverDialect;
  /**
   * The external-table catalog statements of ADR 0065 Decision 10.4. Internal: absent means the
   * executor refuses a run whose inputs carry externals before connecting, so a profile without
   * the capability never leaks external support.
   */
  readonly externalTables?: ExternalCatalogQueries;
  /**
   * The statements `extract` reads besides the introspection and fingerprint ones. Internal:
   * absent means the executor has no `extract`.
   */
  readonly extract?: ExtractCatalogQueries;
  /** The catalog fingerprint statements. */
  readonly fingerprint: FingerprintQueries;
  /** How the drop guards of ADR 0010 Decision 4 fail and are removed. */
  readonly guard: MysqlGuardRules;
  /** The introspection statements, `COLUMN_TYPE` parser and `COLUMN_DEFAULT` reader. */
  readonly introspection: MysqlIntrospection;
  readonly lock: MysqlLockRules;
  /** The environment variable that supplies the password when the target has none. */
  readonly passwordVariable: string;
  /**
   * The statements the replay of a migration prefix reads besides the introspection and
   * fingerprint ones. Internal: absent means the executor has no `adopt` and no `compact`.
   */
  readonly replay?: MysqlReplayQueries;
  readonly session: MysqlSessionSettings;
  /** Databases a target may not name, in lower case. */
  readonly systemDatabases: readonly string[];
  /** The URL scheme of a target, without `://`. */
  readonly targetScheme: string;
  /** The grammar's comment rules, which the script protocol uses to split. */
  readonly trivia: MysqlTrivia;
}

/** MySQL 8.4's driver profile: `executor` is `mysqlExecutor(mysqlProfile)`. */
export const mysqlProfile: MysqlDriverProfile = Object.freeze({
  checkServerVersion,
  dataStatements: true,
  dialect: Object.freeze({ canonicalDatabaseSchema, name: "mysql" }),
  externalTables: mysqlExternalCatalogQueries,
  extract: mysqlExtractCatalogQueries,
  fingerprint: mysqlFingerprintQueries,
  // ER_CHECK_CONSTRAINT_VIOLATED.
  guard: Object.freeze({ drop: "dropCheck", violationErrno: 3819 }),
  introspection: mysqlIntrospection,
  // `max_execution_time` ends a waiting `SELECT GET_LOCK` with error 3024.
  lock: Object.freeze({
    timeout: -1,
    withoutTimeLimit: (select: string) =>
      select.replace(/^SELECT /, "SELECT /*+ SET_VAR(max_execution_time = 0) */ "),
  }),
  passwordVariable: mysqlTargetRules.passwordVariable,
  replay: mysqlReplayQueries,
  session: mysqlSessionSettings,
  systemDatabases: mysqlTargetRules.systemDatabases,
  targetScheme: mysqlTargetRules.targetScheme,
  trivia: mysqlTrivia,
});

/**
 * The external-check options of a profile under an actual connection identity: the profile's
 * catalog capability, its active COLUMN_TYPE parser, and the identity read from the session.
 * `undefined` when the profile lacks the capability, in which case the executor refuses any run
 * whose inputs carry externals before connecting.
 */
export const externalCheckOptions = (
  profile: MysqlDriverProfile,
  identity: MysqlConnectionIdentity,
): ExternalCheckOptions | undefined =>
  profile.externalTables === undefined
    ? undefined
    : {
        connectionDatabase: identity.database,
        lowerCaseTableNames: identity.lowerCaseTableNames,
        parseColumnType: profile.introspection.parseColumnType,
        queries: profile.externalTables,
      };
