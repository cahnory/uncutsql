// Target parsing, redaction, session setup, the version check and lower_case_table_names (ADR 0010
// Decision 7, Connection configuration and the CLI).
import { Effect } from "effect";
import mysql from "mysql2/promise";
import type { ConnectionOptions } from "mysql2/promise";

import { describeCause, MysqlExecutionError } from "./error.ts";

const expected = "expected mysql://user@host/database";
const anyScheme = /^[a-z][a-z0-9+.-]*:\/\//i;
// A URL quoted in a message, without the punctuation that follows it in prose.
const embeddedUrl = /mysql:\/\/(?:[^\s'"`<>]*[^\s'"`<>.,;:)\]])?/gi;
const queryPassword = /([?&]password=)([^&#\s]*)/gi;
const mask = "***";

/** The environment variable that supplies the password when the target has none. */
export const passwordVariable = "UNCUTSQL_MYSQL_PASSWORD";

/** Databases that hold the server's own objects and never receive migrations. */
const systemDatabases = new Set(["information_schema", "mysql", "performance_schema", "sys"]);

const decode = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** The user-info password of a URL-like target and the offsets of its raw text, if any. */
const userInfoPassword = (target: string): { end: number; start: number } | undefined => {
  const scheme = anyScheme.exec(target);
  if (!scheme) {
    return undefined;
  }
  const authorityStart = scheme[0].length;
  const queryStart = target.indexOf("?", authorityStart);
  const candidate = target.slice(authorityStart, queryStart < 0 ? undefined : queryStart);
  // The user information ends at the last "@" so that an unencoded "@" or "/" in the password is
  // still masked.
  const at = candidate.lastIndexOf("@");
  const colon = at < 0 ? -1 : candidate.slice(0, at).indexOf(":");
  if (colon < 0) {
    return undefined;
  }
  return { end: authorityStart + at, start: authorityStart + colon + 1 };
};

/** The passwords written in a target, raw and decoded, longest first. */
const passwords = (target: string): readonly string[] => {
  const found = new Set<string>();
  const info = userInfoPassword(target);
  if (info && info.end > info.start) {
    const raw = target.slice(info.start, info.end);
    found.add(raw).add(decode(raw));
  }
  for (const match of target.matchAll(queryPassword)) {
    if (match[2]) {
      found.add(match[2]).add(decode(match[2]));
    }
  }
  return [...found].filter((value) => value !== "");
};

/** The target with the password of its user information and of any `password` parameter masked. */
export const redactTarget = (target: string): string => {
  const info = userInfoPassword(target);
  const masked =
    info && info.end > info.start
      ? target.slice(0, info.start) + mask + target.slice(info.end)
      : target;
  return masked.replace(queryPassword, (_, prefix: string, value: string) =>
    value === "" ? prefix : prefix + mask,
  );
};

/**
 * Masks in `message` the passwords of `target`, every extra `secrets` (the password from the
 * environment) and the password of any MySQL URL.
 */
export const redactMessage = (
  message: string,
  target?: string,
  secrets: readonly string[] = [],
): string => {
  let text = message;
  if (target !== undefined) {
    text = text.split(target).join(redactTarget(target));
  }
  const all = [...(target === undefined ? [] : passwords(target)), ...secrets]
    .filter((secret) => secret !== "")
    .toSorted((a, b) => b.length - a.length);
  for (const secret of all) {
    text = text.split(secret).join(mask);
  }
  return text.replace(embeddedUrl, (url) => redactTarget(url));
};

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
    message: redactMessage(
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
 * password in the URL, `UNCUTSQL_MYSQL_PASSWORD` supplies it, if set.
 */
export const parseTarget = (
  target: string,
  env: Environment = processEnv(),
): Effect.Effect<MysqlTarget, MysqlExecutionError> =>
  Effect.suspend(() => {
    const envPassword = env[passwordVariable];
    const fail = (reason: string) =>
      Effect.fail(
        new MysqlExecutionError({
          message: redactMessage(
            `Invalid MySQL target ${JSON.stringify(redactTarget(target))}: ${reason}`,
            target,
            envPassword === undefined ? [] : [envPassword],
          ),
        }),
      );
    if (!/^mysql:\/\//i.test(target) || !URL.canParse(target)) {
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
    if (systemDatabases.has(database.toLowerCase())) {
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
    secrets.set(parsed, { password, target });
    return Effect.succeed(parsed);
  });

/** The mysql2 options of a connection to `target` (Decision 7). Internal. */
export const connectionOptions = (target: MysqlTarget): ConnectionOptions => {
  const password = secretOf(target)?.password;
  return {
    charset: "utf8mb4_0900_ai_ci",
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
  readonly close: () => Promise<void>;
}

/** Opens one connection to `target` with {@link connectionOptions}. */
export const openConnection = (
  target: MysqlTarget,
): Effect.Effect<MysqlConnection, MysqlExecutionError> =>
  Effect.tryPromise({
    catch: (cause) =>
      failureFor(`Cannot connect to ${target.redacted}: ${describeCause(cause)}`, target),
    try: async () => {
      const connection = await mysql.createConnection(connectionOptions(target));
      return {
        close: () => connection.end(),
        query: async (sql: string) => {
          const [rows] = await connection.query(sql);
          return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
        },
      };
    },
  });

/** ADR 0009 Decision 1's `sql_mode`, which every migration session sets. */
export const sessionSqlMode =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

/** The server's default `lock_wait_timeout`, which the driver lowers to 5 s. */
const defaultLockWaitTimeout = "31536000";

/**
 * The session statements, given the session's `lock_wait_timeout`. A value configured on the
 * server is kept; the default of one year becomes 5 s, as the other drivers' bound.
 */
export const sessionStatements = (lockWaitTimeout: string): readonly string[] => [
  `SET SESSION sql_mode = '${sessionSqlMode}'`,
  "SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  "SET SESSION foreign_key_checks = 1",
  ...(lockWaitTimeout.trim() === defaultLockWaitTimeout
    ? ["SET SESSION lock_wait_timeout = 5"]
    : []),
];

/** The session values that setup must leave, read back after the statements. */
const expectedSettings: Readonly<Record<string, string>> = {
  character_set_client: "utf8mb4",
  character_set_connection: "utf8mb4",
  character_set_results: "utf8mb4",
  collation_connection: "utf8mb4_0900_ai_ci",
  foreign_key_checks: "1",
  sql_mode: sessionSqlMode,
};

const readBack = `SELECT ${Object.keys(expectedSettings)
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
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [before] = yield* run(
      session,
      "SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout",
      "Read lock_wait_timeout",
      target,
    );
    const lockWaitTimeout = text(before?.["lock_wait_timeout"]);
    for (const statement of sessionStatements(lockWaitTimeout)) {
      yield* run(session, statement, `Session setup (${statement})`, target);
    }
    const [after] = yield* run(session, readBack, "Read the session settings back", target);
    const wrong = Object.entries(expectedSettings)
      .filter(([name, value]) => text(after?.[name]) !== value)
      .map(([name, value]) => `${name} is ${JSON.stringify(text(after?.[name]))}, not ${value}`);
    if (lockWaitTimeout.trim() === defaultLockWaitTimeout) {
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
): Effect.Effect<string, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [row] = yield* run(session, "SELECT VERSION() AS version", "Read VERSION()", target);
    const version = text(row?.["version"]);
    yield* checkServerVersion(version);
    return version;
  });

/** Reads the server's `lower_case_table_names` (0, 1 or 2), once per connection. */
export const readLowerCaseTableNames = (
  session: MysqlSession,
  target?: MysqlTarget,
): Effect.Effect<number, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [row] = yield* run(
      session,
      "SELECT @@GLOBAL.lower_case_table_names AS lower_case_table_names",
      "Read lower_case_table_names",
      target,
    );
    return Number(text(row?.["lower_case_table_names"]));
  });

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
