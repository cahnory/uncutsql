// Target parsing, redaction, session setup, the version check and lower_case_table_names (ADR 0010
// Decision 7, Connection configuration and the CLI).
import { Effect } from "effect";
import mysql from "mysql2/promise";
import type { ConnectionOptions } from "mysql2/promise";

import { escapeRegExp, redactUrlMessage, redactUrlTarget } from "@uncutsql/core/utils";

import { describeCause, MysqlExecutionError } from "./error.ts";

/** The environment variable that supplies the password when the target has none. */
export const passwordVariable = "UNCUTSQL_MYSQL_PASSWORD";

/** The target fields of a driver profile (ADR 0012 Decision 4). */
export interface MysqlTargetRules {
  /**
   * The environment variable that supplies the password when the target has none:
   * {@link passwordVariable} when absent.
   */
  readonly passwordVariable?: string;
  /** Databases that hold the server's own objects and never receive migrations, in lower case. */
  readonly systemDatabases: readonly string[];
  /** The URL scheme of a target, without `://`: `mysql`. */
  readonly targetScheme: string;
}

/** MySQL's target rules: the `mysql` scheme, the four system databases and the password variable. */
export const mysqlTargetRules: MysqlTargetRules & { readonly passwordVariable: string } =
  Object.freeze({
    passwordVariable,
    systemDatabases: Object.freeze(["information_schema", "mysql", "performance_schema", "sys"]),
    targetScheme: "mysql",
  });

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** The target with the password of its user information and of any `password` parameter masked. */
export const redactTarget = redactUrlTarget;

/**
 * Masks in `message` the passwords of `target`, every extra `secrets` and the password of any URL
 * of `scheme`. Internal: {@link redactMessage} is its `mysql` instance.
 */
export const redactMessageOf = (
  scheme: string,
  message: string,
  target?: string,
  secrets: readonly string[] = [],
): string => redactUrlMessage(message, { schemes: [scheme], secrets, target });

/**
 * Masks in `message` the passwords of `target`, every extra `secrets` (the password from the
 * environment) and the password of any MySQL URL.
 */
export const redactMessage = (
  message: string,
  target?: string,
  secrets: readonly string[] = [],
): string => redactMessageOf(mysqlTargetRules.targetScheme, message, target, secrets);

/** A parsed migration target. It holds the password but never prints it. */
export interface MysqlTarget {
  /** The connection's database: unqualified objects and the history tables live there. */
  readonly database: string;
  readonly host: string;
  readonly port: number | undefined;
  /** The target with its password masked: the only form that error messages use. */
  readonly redacted: string;
  /** The Unix socket path, when `?socket=` selects one. */
  readonly socket: string | undefined;
  /** Whether `?ssl=true` enables TLS with certificate verification. */
  readonly ssl: boolean;
  readonly user: string;
}

interface Secret {
  readonly password: string | undefined;
  readonly scheme: string;
  readonly target: string;
}

// The password and the raw target stay outside the target objects, so that logging a target never
// prints its password.
const secrets = new WeakMap<MysqlTarget, Secret>();

const secretOf = (target: MysqlTarget | undefined): Secret | undefined =>
  target === undefined ? undefined : secrets.get(target);

const failureFor = (message: string, target?: MysqlTarget) => {
  const secret = secretOf(target);
  return new MysqlExecutionError({
    message: redactMessageOf(
      secret?.scheme ?? mysqlTargetRules.targetScheme,
      message,
      secret?.target,
      secret?.password === undefined ? [] : [secret.password],
    ),
  });
};

type Environment = Readonly<Record<string, string | undefined>>;

const processEnv = (): Environment =>
  (globalThis as { process?: { env?: Environment } }).process?.env ?? {};

/**
 * Parses `mysql://user[:password]@host[:port]/database[?socket=/path&ssl=true]`. The database is
 * required and may not be a system database; any other parameter or scheme is refused. Without a
 * password in the URL, `UNCUTSQL_MYSQL_PASSWORD` supplies it, if set. `rules` replace the scheme,
 * the system databases and the password variable.
 */
export const parseTarget = (
  target: string,
  env: Environment = processEnv(),
  rules: MysqlTargetRules = mysqlTargetRules,
): Effect.Effect<MysqlTarget, MysqlExecutionError> =>
  Effect.suspend(() => {
    const scheme = rules.targetScheme;
    const expected = `expected ${scheme}://user@host/database`;
    const envPassword = env[rules.passwordVariable ?? passwordVariable];
    const fail = (reason: string) =>
      Effect.fail(
        new MysqlExecutionError({
          message: redactMessageOf(
            scheme,
            `Invalid target ${JSON.stringify(redactTarget(target))}: ${reason}`,
            target,
            envPassword === undefined ? [] : [envPassword],
          ),
        }),
      );
    if (!new RegExp(`^${escapeRegExp(scheme)}:\\/\\/`, "i").test(target) || !URL.canParse(target)) {
      return fail(expected);
    }
    const url = new URL(target);
    if (url.username === "" || url.hostname === "" || url.hash !== "") {
      return fail(expected);
    }
    const path = url.pathname.slice(1);
    if (!url.pathname.startsWith("/") || path === "" || path.includes("/")) {
      return fail(`${expected} (the database is required)`);
    }
    const database = decode(path);
    if (rules.systemDatabases.includes(database.toLowerCase())) {
      return fail(
        `${JSON.stringify(database)} is a system database; name the application's database`,
      );
    }
    let socket: string | undefined;
    let ssl = false;
    const seen = new Set<string>();
    for (const [name, value] of url.searchParams) {
      if (seen.has(name)) {
        return fail(`${expected} (the parameter ${JSON.stringify(name)} is repeated)`);
      }
      seen.add(name);
      if (name === "socket" && value !== "") {
        socket = value;
      } else if (name === "ssl" && value === "true") {
        ssl = true;
      } else {
        return fail(
          `${expected} (unsupported parameter ${JSON.stringify(name)}; only socket=/path and ssl=true are accepted)`,
        );
      }
    }
    const port = url.port === "" ? undefined : Number(url.port);
    const password = url.password !== "" ? decode(url.password) : envPassword;
    const parsed: MysqlTarget = {
      database,
      host: url.hostname,
      port,
      redacted: redactTarget(target),
      socket,
      ssl,
      user: decode(url.username),
    };
    secrets.set(parsed, { password, scheme, target });
    return Effect.succeed(parsed);
  });

/** ADR 0009 Decision 1's `sql_mode`, which every migration session sets. */
export const sessionSqlMode =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

/** The session fields of a driver profile (ADR 0012 Decision 4). */
export interface MysqlSessionSettings {
  /** mysql2's `charset` option: the collation whose id the handshake sends. */
  readonly clientCharset: string;
  /** The server's default `lock_wait_timeout`, which the driver lowers to 5 s. */
  readonly defaultLockWaitTimeout: string;
  /** The utf8mb4 collation of `SET NAMES utf8mb4 COLLATE …`, read back as `collation_connection`. */
  readonly namesCollation: string;
  /** The `sql_mode` the session sets and reads back verbatim. */
  readonly sqlMode: string;
}

/** MySQL 8.4's session: ADR 0009's mode, `utf8mb4_0900_ai_ci` and a one-year lock wait. */
export const mysqlSessionSettings: MysqlSessionSettings = Object.freeze({
  clientCharset: "utf8mb4_0900_ai_ci",
  defaultLockWaitTimeout: "31536000",
  namesCollation: "utf8mb4_0900_ai_ci",
  sqlMode: sessionSqlMode,
});

/** The mysql2 options of a connection to `target` (Decision 7). Internal. */
export const connectionOptions = (
  target: MysqlTarget,
  settings: MysqlSessionSettings = mysqlSessionSettings,
): ConnectionOptions => {
  const password = secretOf(target)?.password;
  return {
    charset: settings.clientCharset,
    database: target.database,
    // mysql2 otherwise adds IGNORE_SPACE to the session sql_mode.
    flags: ["-IGNORE_SPACE"],
    multipleStatements: false,
    user: target.user,
    ...(password === undefined ? {} : { password }),
    ...(target.socket === undefined
      ? { host: target.host, ...(target.port === undefined ? {} : { port: target.port }) }
      : { socketPath: target.socket }),
    ...(target.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
  };
};

/** The part of a connection that session setup and the checks use. */
export interface MysqlSession {
  /** Runs one statement and returns its rows (none for a statement without a result set). */
  readonly query: (sql: string) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

/** One open connection. Internal: the public API exposes no mysql2 type. */
export interface MysqlConnection extends MysqlSession {
  /** Ends the session; waits for a pending statement. */
  readonly close: () => Promise<void>;
  /** Closes the socket at once, without waiting for a pending statement. */
  readonly destroy: () => void;
}

/** Opens one connection to `target` with {@link connectionOptions}. */
export const openConnection = (
  target: MysqlTarget,
  settings: MysqlSessionSettings = mysqlSessionSettings,
): Effect.Effect<MysqlConnection, MysqlExecutionError> =>
  Effect.tryPromise({
    catch: (cause) =>
      failureFor(`Cannot connect to ${target.redacted}: ${describeCause(cause)}`, target),
    try: async () => {
      const connection = await mysql.createConnection(connectionOptions(target, settings));
      return {
        close: () => connection.end(),
        destroy: () => connection.destroy(),
        query: async (sql: string) => {
          const [rows] = await connection.query(sql);
          return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
        },
      };
    },
  });

/**
 * The session statements, given the session's `lock_wait_timeout`. A value configured on the
 * server is kept; the server default (one year for MySQL) becomes 5 s, as the other drivers' bound.
 */
export const sessionStatements = (
  lockWaitTimeout: string,
  settings: MysqlSessionSettings = mysqlSessionSettings,
): readonly string[] => [
  `SET SESSION sql_mode = '${settings.sqlMode}'`,
  `SET NAMES utf8mb4 COLLATE ${settings.namesCollation}`,
  "SET SESSION foreign_key_checks = 1",
  ...(lockWaitTimeout.trim() === settings.defaultLockWaitTimeout
    ? ["SET SESSION lock_wait_timeout = 5"]
    : []),
];

/** The session values that setup must leave, read back after the statements. */
const expectedSettings = (settings: MysqlSessionSettings): Readonly<Record<string, string>> => ({
  character_set_client: "utf8mb4",
  character_set_connection: "utf8mb4",
  character_set_results: "utf8mb4",
  collation_connection: settings.namesCollation,
  foreign_key_checks: "1",
  sql_mode: settings.sqlMode,
});

const readBack = `SELECT ${Object.keys(expectedSettings(mysqlSessionSettings))
  .map((name) => `@@SESSION.${name} AS ${name}`)
  .join(", ")}, @@SESSION.lock_wait_timeout AS lock_wait_timeout`;

const run = (
  session: MysqlSession,
  sql: string,
  label: string,
  target?: MysqlTarget,
): Effect.Effect<readonly Readonly<Record<string, unknown>>[], MysqlExecutionError> =>
  Effect.tryPromise({
    catch: (cause) => failureFor(`${label}: ${describeCause(cause)}`, target),
    try: () => session.query(sql),
  });

const text = (value: unknown): string =>
  value === null || value === undefined ? "" : String(value);

/**
 * Sets up the session (Decision 7) and verifies it by reading the values back: `sql_mode`, the
 * utf8mb4 connection charset and collation, `foreign_key_checks` and, when the server default is
 * in effect, `lock_wait_timeout = 5`.
 */
export const setUpSession = (
  session: MysqlSession,
  target?: MysqlTarget,
  settings: MysqlSessionSettings = mysqlSessionSettings,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [before] = yield* run(
      session,
      "SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout",
      "Read lock_wait_timeout",
      target,
    );
    const lockWaitTimeout = text(before?.["lock_wait_timeout"]);
    for (const statement of sessionStatements(lockWaitTimeout, settings)) {
      yield* run(session, statement, `Session setup (${statement})`, target);
    }
    const [after] = yield* run(session, readBack, "Read the session settings back", target);
    const wrong = Object.entries(expectedSettings(settings))
      .filter(([name, value]) => text(after?.[name]) !== value)
      .map(([name, value]) => `${name} is ${JSON.stringify(text(after?.[name]))}, not ${value}`);
    if (lockWaitTimeout.trim() === settings.defaultLockWaitTimeout) {
      const actual = text(after?.["lock_wait_timeout"]);
      if (actual !== "5") {
        wrong.push(`lock_wait_timeout is ${JSON.stringify(actual)}, not 5`);
      }
    }
    if (wrong.length > 0) {
      return yield* Effect.fail(
        failureFor(`Session setup did not take effect: ${wrong.join("; ")}`, target),
      );
    }
  });

/** Refuses a server whose `VERSION()` does not start with `8.4.` (any patch and suffix). */
export const checkServerVersion = (version: string): Effect.Effect<void, MysqlExecutionError> =>
  version.startsWith("8.4.")
    ? Effect.void
    : Effect.fail(
        new MysqlExecutionError({
          message: `@uncutsql/mysql targets MySQL 8.4 LTS (VERSION() is ${JSON.stringify(version)})`,
        }),
      );

/** Reads `VERSION()`, applies {@link checkServerVersion} and returns the version. */
export const verifyServerVersion = (
  session: MysqlSession,
  target?: MysqlTarget,
  check: (version: string) => Effect.Effect<void, MysqlExecutionError> = checkServerVersion,
): Effect.Effect<string, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [row] = yield* run(session, "SELECT VERSION() AS version", "Read VERSION()", target);
    const version = text(row?.["version"]);
    yield* check(version);
    return version;
  });

/** The actual connection identity, read once per connection. */
export interface MysqlConnectionIdentity {
  /** The connection's database as `DATABASE()` returns it, which can differ in case from the target's spelling. */
  readonly database: string;
  /** The server's `lower_case_table_names` (0, 1 or 2). */
  readonly lowerCaseTableNames: number;
}

/**
 * The catalog side of the connection identity, read SEPARATELY from the basic identity and only
 * when external tables actually require it (externals.ts reads it at the start of a check that
 * resolves table identities, under the lock and before any TABLES read). Splitting the two keeps
 * the established ordering — basic `DATABASE()`/`lower_case_table_names` read, then the name-case
 * rule, then the lock — and keeps runs without externals issuing no catalog statements at all.
 */
export interface MysqlCatalogIdentity {
  /**
   * The connection database's catalog spelling — the one `SCHEMATA` row the server flags as
   * current — or `null` when zero or several rows are flagged, in which case the catalog
   * spelling is unresolved and non-ASCII ownership fails closed.
   */
  readonly catalogDatabase: string | null;
  /** Every `SCHEMA_NAME` spelling visible to the connection, as `INFORMATION_SCHEMA.SCHEMATA` retains them. */
  readonly catalogSchemas: readonly string[];
}

/**
 * The catalog read of the connection identity: every schema spelling the connection can see,
 * with the server itself flagging the row of the connection database (`SCHEMA_NAME = DATABASE()`
 * under the catalog's own collation). The flag is the server's answer, not a JavaScript fold:
 * at setting 2 `DATABASE()` can return a different spelling than the catalog retains, and only
 * the server knows they are the same database. Zero or several flagged rows leave the catalog
 * spelling unresolved (`null`), which the external check treats fail-closed.
 */
export const connectionCatalogIdentityQuery =
  "SELECT SCHEMA_NAME AS name, (SCHEMA_NAME = DATABASE()) AS is_current FROM INFORMATION_SCHEMA.SCHEMATA";

/** The server's flag of a comparison expression, however the driver decodes it. */
const flagOf = (value: unknown): boolean => value === 1 || value === "1" || value === true;

/**
 * Reads the actual `DATABASE()` and `lower_case_table_names` together, once per connection. The
 * actual database spelling matters for the external check's connection-owned rejection and
 * candidate resolution, which the target URL's spelling cannot give. This is the BASIC identity
 * only: the catalog spellings are read separately (see {@link readConnectionCatalogIdentity}).
 */
export const readConnectionIdentity = (
  session: MysqlSession,
  target?: MysqlTarget,
): Effect.Effect<MysqlConnectionIdentity, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [row] = yield* run(
      session,
      "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lower_case_table_names",
      "Read the connection identity",
      target,
    );
    return {
      database: text(row?.["db"]),
      lowerCaseTableNames: Number(text(row?.["lower_case_table_names"])),
    };
  });

/**
 * Reads the catalog side of the connection identity — every schema spelling plus the server-
 * flagged row of the connection database. Called only when external tables actually require it.
 */
export const readConnectionCatalogIdentity = (
  session: MysqlSession,
  target?: MysqlTarget,
): Effect.Effect<MysqlCatalogIdentity, MysqlExecutionError> =>
  Effect.gen(function* () {
    const schemata = yield* run(
      session,
      connectionCatalogIdentityQuery,
      "Read the connection database's catalog spelling",
      target,
    );
    const flagged = schemata.filter((schema) => flagOf(schema["is_current"]));
    return {
      catalogDatabase: flagged.length === 1 ? text(flagged[0]!["name"]) : null,
      catalogSchemas: schemata.map((schema) => text(schema["name"])),
    };
  });

/** Reads the server's `lower_case_table_names` (0, 1 or 2), once per connection. */
export const readLowerCaseTableNames = (
  session: MysqlSession,
  target?: MysqlTarget,
): Effect.Effect<number, MysqlExecutionError> =>
  Effect.map(readConnectionIdentity(session, target), (identity) => identity.lowerCaseTableNames);

/**
 * The connection-name fold shared by the lock name and the run's managed name checks: the
 * identity at `lower_case_table_names` 0, lower case at 1 and 2, exactly as the lock name has
 * always folded. The external check does NOT use this fold — its per-part relation (externals.ts)
 * folds only proven ASCII parts and keeps non-ASCII parts exact — but lockName and the managed
 * folding keep these historical bytes.
 */
export const foldConnectionName = (name: string, lowerCaseTableNames: number): string =>
  lowerCaseTableNames === 0 ? name : name.toLowerCase();

export const lowerCaseNamesMessage =
  "lower_case_table_names=1 stores names in lower case; declare database, table and view names in lower case";

/**
 * Under `lower_case_table_names=1`, refuses database, table and view names with an upper-case
 * letter. Under 0 and 2 the server reports declared spelling, and every name is accepted.
 */
export const checkNameCase = (
  lowerCaseTableNames: number,
  names: readonly string[],
): Effect.Effect<void, MysqlExecutionError> => {
  if (lowerCaseTableNames !== 1) {
    return Effect.void;
  }
  const upper = [...new Set(names.filter((name) => /\p{Lu}/u.test(name)))];
  return upper.length === 0
    ? Effect.void
    : Effect.fail(
        new MysqlExecutionError({
          message: `${lowerCaseNamesMessage} (${upper.map((name) => JSON.stringify(name)).join(", ")})`,
        }),
      );
};
