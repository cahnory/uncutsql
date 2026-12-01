// Target, instance options, opening, locking and settings (ADR 0014 Decision 7). Internal pieces
// here use `@duckdb/node-api` types; the entry point re-exports only `parseTarget`.
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { Effect } from "effect";

import { describeCause, DuckdbExecutionError } from "./error.ts";

const fail = (message: string) => new DuckdbExecutionError({ message });

const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const driveLetter = /^[A-Za-z]:/;

/** The real path of `path`, or of its directory when the file does not exist yet. */
const realPath = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    try {
      return resolve(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
};

/**
 * Parses an `apply` target: the path of a DuckDB database file, absolute or relative to the
 * working directory, returned as its real path. `:memory:`, an empty string and any `scheme:`
 * prefix (`md:`, `s3://`, `duckdb:`) are refused; a Windows drive letter is a path.
 */
export const parseTarget = (target: string): Effect.Effect<string, DuckdbExecutionError> =>
  Effect.suspend(() =>
    target.trim() === "" ||
    target === ":memory:" ||
    (scheme.test(target) && !driveLetter.test(target))
      ? Effect.fail(
          fail(`expected the path of a DuckDB database file, got ${JSON.stringify(target)}`),
        )
      : Effect.sync(() => realPath(resolve(target))),
  );

/** The options of every instance the driver opens, read back by {@link verifyEngine}. */
export const instanceOptions: Readonly<Record<string, string>> = {
  autoinstall_known_extensions: "false",
  autoload_known_extensions: "false",
  enable_external_access: "false",
  preserve_identifier_case: "preserve_case",
};

/** The `version()` the driver accepts. */
export const supportedVersion = "v2.0.1";

const legacyParser = "enable_legacy_parser";

/** What {@link verifyEngine} reads: the `version()` and the relevant `duckdb_settings()` rows. */
export interface EngineState {
  readonly settings: Readonly<Record<string, string>>;
  readonly version: string;
}

/** Refuses an engine whose version or settings differ from what the driver assumes. */
export const checkEngine = (state: EngineState): Effect.Effect<void, DuckdbExecutionError> => {
  const problem =
    state.version !== supportedVersion
      ? `version() is ${JSON.stringify(state.version)}`
      : legacyParser in state.settings
        ? `${legacyParser} is present in duckdb_settings()`
        : Object.entries(instanceOptions)
            .filter(([name, value]) => state.settings[name] !== value)
            .map(
              ([name, value]) =>
                `${name} is ${JSON.stringify(state.settings[name] ?? null)}, expected ${JSON.stringify(value)}`,
            )[0];
  return problem === undefined
    ? Effect.void
    : Effect.fail(fail(`@uncutsql/duckdb targets DuckDB 2.0.1 (${problem})`));
};

const rows = async (
  connection: DuckDBConnection,
  sql: string,
): Promise<readonly Record<string, unknown>[]> =>
  (await connection.runAndReadAll(sql)).getRowObjectsJson();

/** Reads the engine's version and settings and applies {@link checkEngine}. */
export const verifyEngine = (
  connection: DuckDBConnection,
): Effect.Effect<void, DuckdbExecutionError> =>
  Effect.tryPromise({
    catch: (cause) => fail(`Read the DuckDB settings: ${describeCause(cause)}`),
    try: async (): Promise<EngineState> => {
      const names = [...Object.keys(instanceOptions), legacyParser]
        .map((name) => `'${name}'`)
        .join(", ");
      const settings = await rows(
        connection,
        `SELECT name, value FROM duckdb_settings() WHERE name IN (${names})`,
      );
      const [version] = await rows(connection, "SELECT version() AS version");
      return {
        settings: Object.fromEntries(
          settings.map((row) => [String(row["name"]), String(row["value"])]),
        ),
        version: String(version?.["version"]),
      };
    },
  }).pipe(Effect.flatMap(checkEngine));

/** How {@link openDatabase} opens a file. */
export interface OpenOptions {
  readonly readOnly?: boolean;
  /** How long a refused open is retried, in milliseconds. */
  readonly retryFor?: number;
}

/** The interval between two attempts to open a locked file. */
const retryInterval = 50;
const lockConflict = /Could not set lock on file/;

const lockedMessage = (path: string, cause: unknown) =>
  `Another process holds the DuckDB database ${path} (DuckDB allows one writing process); retry when it has finished: ${describeCause(cause)}`;

/**
 * Opens `path` with {@link instanceOptions} through `DuckDBInstance.create`, never `fromCache`, and
 * retries an open refused by another process's lock for up to `retryFor` milliseconds (5000).
 */
export const openInstance = (
  path: string,
  options: OpenOptions = {},
): Effect.Effect<DuckDBInstance, DuckdbExecutionError> =>
  Effect.tryPromise({
    catch: (cause) =>
      cause instanceof DuckdbExecutionError
        ? cause
        : fail(`Cannot open the DuckDB database ${path}: ${describeCause(cause)}`),
    try: async () => {
      const { DuckDBInstance } = await import("@duckdb/node-api");
      const deadline = Date.now() + (options.retryFor ?? 5000);
      const settings = {
        ...instanceOptions,
        access_mode: options.readOnly ? "READ_ONLY" : "READ_WRITE",
      };
      for (;;) {
        try {
          return await DuckDBInstance.create(path, settings);
        } catch (cause) {
          if (!lockConflict.test(describeCause(cause))) {
            throw cause;
          }
          if (Date.now() >= deadline) {
            throw fail(lockedMessage(path, cause));
          }
          await sleep(retryInterval);
        }
      }
    },
  });

/**
 * Opens `path`, checks the engine, runs `body` on one connection, and closes the connection and
 * the instance, which releases the file lock.
 */
export const withDatabase = <A, E, R>(
  path: string,
  options: OpenOptions,
  body: (connection: DuckDBConnection) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | DuckdbExecutionError, R> =>
  Effect.acquireUseRelease(
    openInstance(path, options),
    (instance) =>
      Effect.acquireUseRelease(
        Effect.tryPromise({
          catch: (cause) =>
            fail(`Cannot connect to the DuckDB database ${path}: ${describeCause(cause)}`),
          try: () => instance.connect(),
        }),
        (connection) => verifyEngine(connection).pipe(Effect.flatMap(() => body(connection))),
        (connection) => Effect.sync(() => connection.closeSync()),
      ),
    (instance) => Effect.sync(() => instance.closeSync()),
  );

// The tail of the operations queued on each real path. It holds no configuration, and different
// paths never wait on each other.
const running = new Map<string, Promise<void>>();

/**
 * Runs `effect` after every operation already queued on `path` in this process, so that two
 * operations on one file never hold two independent instances at once.
 */
export const serialize = <A, E, R>(
  path: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const previous = running.get(path) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => current);
    running.set(path, tail);
    return Effect.promise(() => previous).pipe(
      Effect.flatMap(() => effect),
      Effect.ensuring(
        Effect.sync(() => {
          release();
          if (running.get(path) === tail) {
            running.delete(path);
          }
        }),
      ),
    );
  });

/** The number of paths with queued operations, for tests. */
export const queuedPaths = (): number => running.size;
