// The MariaDB 12.3 LTS driver (ADR 0012): MySQL's executor under MariaDB's profile. mysql2 stays
// behind `@uncutsql/mysql-driver`; this entry point exposes no mysql2 type.
import type { Effect } from "effect";

import type { MigrationExecutor } from "@uncutsql/core";
import { mysqlExecutor, parseTarget as parseMysqlTarget } from "@uncutsql/mysql-driver";
import type { MysqlExecutionError, MysqlTarget } from "@uncutsql/mysql-driver";

import { mariadbProfile, passwordVariable } from "./profile.ts";

export { redactTarget } from "@uncutsql/mysql-driver";

const instance = mysqlExecutor(mariadbProfile);

/** The MariaDB 12.3 executor: `mysqlExecutor` under MariaDB's driver profile. */
export const executor: MigrationExecutor<MysqlExecutionError> = {
  ...instance,
  // A proof of concept: the CLI loads it only when the project accepts it (ADR 0040).
  experimental: true,
  name: "mariadb",
};

export const applyMigrations: MigrationExecutor<MysqlExecutionError>["apply"] = instance.apply;

export const rollbackMigration: MigrationExecutor<MysqlExecutionError>["apply"] = instance.rollback;

type Environment = Readonly<Record<string, string | undefined>>;

const processEnv = (): Environment =>
  (globalThis as { process?: { env?: Environment } }).process?.env ?? {};

/**
 * Parses `mariadb://user[:password]@host[:port]/database[?socket=/path&ssl=true]`. The database is
 * required and may not be a system database; any other parameter or scheme is refused. Without a
 * password in the URL, `UNCUTSQL_MARIADB_PASSWORD` supplies it, if set.
 */
export const parseTarget = (
  target: string,
  env: Environment = processEnv(),
): Effect.Effect<MysqlTarget, MysqlExecutionError> =>
  parseMysqlTarget(target, env, {
    passwordVariable,
    systemDatabases: mariadbProfile.systemDatabases,
    targetScheme: mariadbProfile.targetScheme,
  });
