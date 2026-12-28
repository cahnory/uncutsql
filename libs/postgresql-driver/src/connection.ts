// Target parsing, session setup and redaction (ADR 0004, Connection configuration).
import { Console, Effect } from "effect";
import pg from "pg";

import type { ExecutionOptions } from "@uncutsql/core";
import { redactUrlMessage, redactUrlTarget } from "@uncutsql/core/utils";

import { describeCause, PostgresExecutionError } from "./error.ts";

const targetScheme = /^postgres(?:ql)?:\/\//i;

/** The target with the password of its user information and of its `password` parameter masked. */
export const redactTarget = redactUrlTarget;

/** Masks every password of `target`, and of any PostgreSQL URL, that appears in `message`. */
export const redactMessage = (message: string, target?: string): string =>
  redactUrlMessage(message, { schemes: ["postgres", "postgresql"], target });

/** A parsed migration target. It holds the password but never prints it. */
export interface PostgresTarget {
  readonly database: string | undefined;
  readonly host: string | undefined;
  readonly port: number | undefined;
  /** The target with its password masked: the only form that error messages use. */
  readonly redacted: string;
  /** Whether the host is a Unix socket directory. */
  readonly socket: boolean;
  readonly user: string | undefined;
}

// The connection strings stay outside the target objects, so that logging a target never prints
// its password.
const connectionStrings = new WeakMap<PostgresTarget, string>();

const failure = (message: string, target?: string) =>
  new PostgresExecutionError({ message: redactMessage(message, target) });

/**
 * Parses a `postgres://` or `postgresql://` target with `pg`'s connection-string support: `?host=`
 * socket directories, `sslmode` and libpq `options` included. The password may be omitted and
 * supplied through `PGPASSWORD` or `~/.pgpass`.
 */
export const parseTarget = (
  target: string,
): Effect.Effect<PostgresTarget, PostgresExecutionError> =>
  Effect.suspend(() => {
    if (!targetScheme.test(target)) {
      return Effect.fail(
        failure(
          `expected a postgres:// or postgresql:// URL, got ${JSON.stringify(redactTarget(target))}`,
          target,
        ),
      );
    }
    return Effect.try({
      catch: (cause) =>
        failure(
          `Invalid PostgreSQL target ${redactTarget(target)}: ${describeCause(cause)}`,
          target,
        ),
      try: () => {
        // Constructing a client parses the target without connecting.
        const client = new pg.Client({ connectionString: target });
        const port = Number.isNaN(client.port) ? undefined : client.port;
        const host = client.host || undefined;
        const parsed: PostgresTarget = {
          database: client.database || undefined,
          host,
          port,
          redacted: redactTarget(target),
          socket: host?.startsWith("/") ?? false,
          user: client.user || undefined,
        };
        connectionStrings.set(parsed, target);
        return parsed;
      },
    });
  });

/** A setting of the driver's sessions. `quoted`: SQL writes the value as a string literal. */
interface Setting {
  readonly name: string;
  readonly quoted?: boolean;
  readonly value: string;
}

/** The settings under which every statement of a script is read. */
const scriptSettings: readonly Setting[] = [
  { name: "search_path", value: "public" },
  { name: "standard_conforming_strings", value: "on" },
  { name: "client_encoding", quoted: true, value: "UTF8" },
];

/**
 * The settings every connection sends as startup options, so that `RESET` and `DEFAULT` give them
 * whatever the role and database defaults are (ADR 0075 Decision 13.3). No value holds a space,
 * and the string is split on spaces without quoting: an empty value is written as nothing.
 */
const startupSettings: readonly Setting[] = [
  ...scriptSettings,
  { name: "row_security", value: "on" },
  { name: "default_tablespace", value: "" },
  { name: "default_table_access_method", value: "heap" },
];

/**
 * An unconnected client of `connectionString` whose startup options are the user's (the URL's
 * `options`, else `PGOPTIONS`) followed by the driver's, which therefore win.
 */
export const createClient = (connectionString: string | undefined): pg.Client => {
  const client = new pg.Client({ connectionString });
  // `pg` lets the connection string win over explicit configuration, so the options are merged
  // after it has read both.
  const { connectionParameters } = client as unknown as {
    readonly connectionParameters: { options?: string };
  };
  connectionParameters.options = [
    ...(connectionParameters.options ? [connectionParameters.options] : []),
    ...startupSettings.map(({ name, value }) => `-c ${name}=${value}`),
  ].join(" ");
  return client;
};

/** Opens one `pg.Client` on the target. Internal: the public API exposes no `pg` type. */
export const openClient = (
  target: PostgresTarget,
): Effect.Effect<pg.Client, PostgresExecutionError> =>
  Effect.gen(function* () {
    const notConnected = (cause: unknown) =>
      failure(
        `Cannot connect to ${target.redacted}: ${describeCause(cause)}`,
        connectionStrings.get(target),
      );
    const client = yield* Effect.try({
      catch: notConnected,
      try: () => createClient(connectionStrings.get(target)),
    });
    yield* Effect.tryPromise({ catch: notConnected, try: () => client.connect() }).pipe(
      Effect.tapError(() => Effect.promise(() => client.end().catch(() => undefined))),
    );
    return client;
  });

/** The part of a client that session setup uses. */
export interface PostgresSession {
  readonly query: (sql: string) => Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

const queryValue = (
  session: PostgresSession,
  sql: string,
  column: string,
  label: string,
  target?: PostgresTarget,
): Effect.Effect<string, PostgresExecutionError> =>
  Effect.tryPromise({
    catch: (cause) =>
      failure(
        `${label}: ${describeCause(cause)}`,
        target ? connectionStrings.get(target) : undefined,
      ),
    try: async () => String((await session.query(sql)).rows[0]?.[column] ?? ""),
  });

/** The `name = value` of each script setting, as `SET` takes it. */
const scriptAssignments = scriptSettings.map(
  ({ name, quoted, value }) => `${name} = ${quoted ? `'${value}'` : value}`,
);

const setUp = (
  session: PostgresSession,
  statements: readonly string[],
  target?: PostgresTarget,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.forEach(
    statements,
    (statement) =>
      Effect.tryPromise({
        catch: (cause) =>
          failure(
            `Session setup (${statement}): ${describeCause(cause)}`,
            target ? connectionStrings.get(target) : undefined,
          ),
        try: () => session.query(statement),
      }),
    { discard: true },
  );

/**
 * The `SET LOCAL` statements of each migration transaction, given the session's `lock_timeout`. A
 * `lock_timeout` set through the target's `options` is kept; `0` (no timeout) becomes `5s`, as
 * the SQLite driver's 5000 ms busy timeout. Function bodies are not checked at creation, as in
 * pg_dump, because an `sql` body may read a table a later statement creates (ADR 0023 Decision 6).
 */
export const transactionSettings = (lockTimeout: string): readonly string[] => [
  ...scriptAssignments.map((assignment) => `SET LOCAL ${assignment}`),
  "SET LOCAL check_function_bodies = off",
  ...(lockTimeout.trim() === "0" ? ["SET LOCAL lock_timeout = '5s'"] : []),
];

/** Applies {@link transactionSettings} inside the transaction the driver has just begun. */
export const setUpTransaction = (
  session: PostgresSession,
  target?: PostgresTarget,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    const lockTimeout = yield* queryValue(
      session,
      "SHOW lock_timeout",
      "lock_timeout",
      "Read lock_timeout",
      target,
    );
    yield* setUp(session, transactionSettings(lockTimeout), target);
  });

/**
 * Applies the script settings to the session, for the statements after `COMMIT`, where
 * `SET LOCAL` has no effect (ADR 0030 Decision 4). `lock_timeout` keeps the target's value.
 */
export const setUpSteps = (
  session: PostgresSession,
  target?: PostgresTarget,
): Effect.Effect<void, PostgresExecutionError> =>
  setUp(
    session,
    scriptAssignments.map((assignment) => `SET ${assignment}`),
    target,
  );

/** The advisory lock key: the bytes of `uncutsql`, `0x756E63757473716C`. */
const lockKey = "8461810105991786860";
const lockPollMillis = 100;
const defaultLockMillis = 5000;

/**
 * How a run waits for the migration lock: until it is released, reporting the wait (ADR 0039), or
 * `"deadline"`, until the session's `lock_timeout`, or 5 s without one (`adopt`).
 */
export type MigrationLockWait = ExecutionOptions | "deadline";

const lockDeadline = (session: PostgresSession): Effect.Effect<number, PostgresExecutionError> =>
  Effect.map(
    // `pg_settings` gives the timeout in milliseconds, unlike `SHOW`.
    queryValue(
      session,
      "SELECT setting FROM pg_settings WHERE name = 'lock_timeout'",
      "setting",
      "Read lock_timeout",
    ),
    (timeout) => Date.now() + (Number(timeout) || defaultLockMillis),
  );

const reportLockWait = (
  session: PostgresSession,
  { onLockWait = Console.error }: ExecutionOptions,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.flatMap(
    queryValue(session, "SELECT current_database() AS database", "database", "Read the database"),
    (database) =>
      onLockWait(
        `Waiting for the migration lock of database ${database}: another uncutsql run, or a statement of an interrupted run, holds it.`,
      ),
  );

/**
 * Polls for the migration lock. It runs uninterruptibly except where `restore` is applied, so that
 * an interruption never separates a successful attempt from the release of the lock.
 */
const acquireMigrationLock = (
  session: PostgresSession,
  wait: MigrationLockWait,
  restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
): Effect.Effect<void, PostgresExecutionError> =>
  Effect.gen(function* () {
    const deadline = wait === "deadline" ? yield* restore(lockDeadline(session)) : undefined;
    let reported = false;
    while (true) {
      const acquired = yield* queryValue(
        session,
        `SELECT pg_try_advisory_lock(${lockKey}) AS acquired`,
        "acquired",
        "Acquire the migration lock",
      );
      if (acquired === "true") {
        return;
      }
      if (deadline !== undefined && Date.now() >= deadline) {
        return yield* Effect.fail(
          failure(
            "Another uncutsql run, or a statement of an interrupted run, holds the migration lock; retry when it has finished",
          ),
        );
      }
      if (wait !== "deadline" && !reported) {
        reported = true;
        yield* restore(reportLockWait(session, wait));
      }
      yield* restore(Effect.sleep(lockPollMillis));
    }
  });

/**
 * Runs `use` under the session-level migration lock (ADR 0030 Decision 4, ADR 0039). The lock is
 * polled outside any transaction, because a session waiting for it would hold a snapshot that a
 * concurrent index build waits for. If releasing it fails, the end of the session releases it.
 */
export const withMigrationLock = <A, E, R>(
  session: PostgresSession,
  use: Effect.Effect<A, E, R>,
  wait: MigrationLockWait = {},
): Effect.Effect<A, E | PostgresExecutionError, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.flatMap(acquireMigrationLock(session, wait, restore), () =>
      Effect.ensuring(
        restore(use),
        Effect.promise(async () => {
          await session.query(`SELECT pg_advisory_unlock(${lockKey})`).catch(() => undefined);
        }),
      ),
    ),
  );

/** Refuses a server whose `server_version_num` is not `18xxxx`. */
export const checkServerVersion = (
  versionNum: string,
): Effect.Effect<void, PostgresExecutionError> =>
  /^18\d{4}$/.test(versionNum.trim())
    ? Effect.void
    : Effect.fail(
        new PostgresExecutionError({
          message: `@uncutsql/postgresql targets PostgreSQL 18 (server_version_num is ${JSON.stringify(versionNum)})`,
        }),
      );

/** Reads the server's `server_version_num` and applies {@link checkServerVersion}. */
export const verifyServerVersion = (
  session: PostgresSession,
  target?: PostgresTarget,
): Effect.Effect<void, PostgresExecutionError> =>
  queryValue(
    session,
    "SHOW server_version_num",
    "server_version_num",
    "Read server_version_num",
    target,
  ).pipe(Effect.flatMap(checkServerVersion));

/**
 * Refuses a session whose `session_replication_role` is not `origin`: triggers and foreign keys
 * would not fire. It is read rather than sent as a startup option, which needs a privilege
 * (ADR 0075 Decision 13.3).
 */
export const verifyReplicationRole = (
  session: PostgresSession,
  target?: PostgresTarget,
): Effect.Effect<void, PostgresExecutionError> =>
  queryValue(
    session,
    "SHOW session_replication_role",
    "session_replication_role",
    "Read session_replication_role",
    target,
  ).pipe(
    Effect.flatMap((value) =>
      value === "origin"
        ? Effect.void
        : Effect.fail(
            failure(
              `session_replication_role is ${JSON.stringify(value)}, not "origin": remove the default with ALTER ROLE … RESET session_replication_role or ALTER DATABASE … RESET session_replication_role, or from the server configuration or the target's options`,
            ),
          ),
    ),
  );
