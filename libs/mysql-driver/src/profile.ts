// The driver profile of ADR 0012 Decision 4: the data and rules that `mysqlExecutor(profile)` reads
// instead of MySQL's. Each field is named after what it parameterizes; `mysqlProfile` holds MySQL
// 8.4's values.
import type { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";
import { canonicalDatabaseSchema } from "@uncutsql/mysql";
import type { CharsetDefaults } from "@uncutsql/mysql";
import { mysqlTrivia } from "@uncutsql/mysql/tokens";
import type { MysqlTrivia } from "@uncutsql/mysql/tokens";

import { mysqlFingerprintQueries } from "./catalog.ts";
import type { FingerprintQueries } from "./catalog.ts";
import { checkServerVersion, mysqlSessionSettings, mysqlTargetRules } from "./connection.ts";
import type { MysqlSessionSettings } from "./connection.ts";
import type { MysqlExecutionError } from "./error.ts";
import { mysqlIntrospection } from "./inspect.ts";
import type { MysqlIntrospection } from "./inspect.ts";

/** The dialect an executor serves: its record's name and its canonical form. */
export interface MysqlDriverDialect {
  /**
   * The canonical form of a desired model under the live defaults, compared with the live model
   * (the lowering's `canonicalDatabaseSchema`).
   */
  readonly canonicalDatabaseSchema: (
    model: DatabaseSchema,
    defaults: CharsetDefaults,
  ) => DatabaseSchema;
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

/** The driver profile of ADR 0012 Decision 4. */
export interface MysqlDriverProfile {
  /** Refuses a `VERSION()` outside the supported line. */
  readonly checkServerVersion: (version: string) => Effect.Effect<void, MysqlExecutionError>;
  readonly dialect: MysqlDriverDialect;
  /** The catalog fingerprint statements. */
  readonly fingerprint: FingerprintQueries;
  /** How the drop guards of ADR 0010 Decision 4 fail and are removed. */
  readonly guard: MysqlGuardRules;
  /** The introspection statements, `COLUMN_TYPE` parser and `COLUMN_DEFAULT` reader. */
  readonly introspection: MysqlIntrospection;
  /** The environment variable that supplies the password when the target has none. */
  readonly passwordVariable: string;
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
  dialect: Object.freeze({ canonicalDatabaseSchema, name: "mysql" }),
  fingerprint: mysqlFingerprintQueries,
  // ER_CHECK_CONSTRAINT_VIOLATED.
  guard: Object.freeze({ drop: "dropCheck", violationErrno: 3819 }),
  introspection: mysqlIntrospection,
  passwordVariable: mysqlTargetRules.passwordVariable,
  session: mysqlSessionSettings,
  systemDatabases: mysqlTargetRules.systemDatabases,
  targetScheme: mysqlTargetRules.targetScheme,
  trivia: mysqlTrivia,
});
