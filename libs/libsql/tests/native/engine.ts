// Native libSQL engine for tests only (ADR 0017, Decision 6). libSQL is a library: every check opens
// its own `:memory:` database, or a file in a fresh `mkdtemp` directory, and closes it afterward.
// There is no server, container or download beyond the lockfile. `src/` never imports this file or
// `libsql`. Exported in development only as `@uncutsql/libsql/native-testing`.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type Database from "libsql";

/** A connection of the `libsql` package. */
export type LibsqlDatabase = Database.Database;

/** The `libsql` npm version of the pin. Change it together with `pinnedSqliteVersion`. */
export const pinnedPackage = "libsql 0.5.29";

/** `sqlite_version()` of the pinned engine (ADR 0017 L2). */
export const pinnedSqliteVersion = "3.45.1";

/** `sqlite_source_id()` of the pinned engine (ADR 0017 L2). */
export const pinnedSourceId =
  "2024-01-30 16:01:20 e876e51a0ed5c5b3126f52e532044363a014bc594cfefa87ffb5b82257ccalt1";

/** How the native tests run, read from the environment. */
export type EngineConfig =
  | { readonly kind: "in-process" }
  | { readonly kind: "off"; readonly reason: string };

export const offReason =
  "UNCUTSQL_LIBSQL=off: native libSQL tests are disabled (unset it to run them)";

/**
 * `UNCUTSQL_LIBSQL=off` skips the native tests, and the in-process engine is the default. Any
 * other value of `UNCUTSQL_LIBSQL` is a configuration error.
 */
export const resolveEngineConfig = (
  env: Readonly<Record<string, string | undefined>>,
): EngineConfig => {
  const mode = env["UNCUTSQL_LIBSQL"]?.trim() ?? "";
  if (mode === "off") {
    return { kind: "off", reason: offReason };
  }
  if (mode !== "") {
    throw new Error(`UNCUTSQL_LIBSQL must be "off" or unset, got ${JSON.stringify(mode)}`);
  }
  return { kind: "in-process" };
};

const describe = (cause: unknown): string =>
  cause instanceof Error
    ? cause.message
    : cause === undefined
      ? "no error reported"
      : String(cause);

/** The error of bindings that cannot load, with the underlying error and the remedy. */
export const bindingsUnavailable = (cause: unknown): Error =>
  new Error(
    [
      `The ${pinnedPackage} bindings could not load: ${describe(cause)}`,
      "Remedy: reinstall with `pnpm install` so that libsql and its @libsql/<os>-<cpu> optional",
      "dependency for this platform are installed (optional dependencies must not be omitted), or",
      "set UNCUTSQL_LIBSQL=off to skip the native tests.",
    ].join("\n"),
    { cause },
  );

/** The `libsql` constructor, loaded only when a native check runs. */
export type BindingsLoader = () => Promise<typeof Database>;

export const loadBindings: BindingsLoader = async () => (await import("libsql")).default;

/** Loads the bindings, reporting `bindingsUnavailable` on failure. */
export const bindings = async (load: BindingsLoader = loadBindings): Promise<typeof Database> => {
  try {
    return await load();
  } catch (cause) {
    throw bindingsUnavailable(cause);
  }
};

/** Runs `body` on a fresh connection to `path`, then closes it. */
export const withDatabase = async <A>(
  path: string,
  body: (database: LibsqlDatabase) => A | Promise<A>,
  load: BindingsLoader = loadBindings,
): Promise<A> => {
  const Constructor = await bindings(load);
  const database = new Constructor(path);
  try {
    return await body(database);
  } finally {
    database.close();
  }
};

/** The database file a driver test uses in `directory`. */
export const target = (directory: string): string => join(directory, "target.db");

/**
 * Runs `body` with `target(directory)` of a fresh directory under the system temporary directory,
 * then removes the directory. The directory is a real path.
 */
export const withTarget = async <A>(body: (path: string) => A | Promise<A>): Promise<A> => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "uncutsql-libsql-target-")));
  try {
    return await body(target(directory));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

/** The native engine of a test file. */
export interface NativeEngine {
  /** The `libsql` constructor, to open further connections. */
  readonly bindings: () => Promise<typeof Database>;
  readonly config: EngineConfig;
  /** The `skip` option of every native test: the reason when disabled, `false` otherwise. */
  readonly skip: string | false;
  /** Runs `body` on a fresh file database in its own `mkdtemp` directory, removed afterward. */
  readonly withFile: <A>(
    body: (database: LibsqlDatabase, path: string) => A | Promise<A>,
  ) => Promise<A>;
  /** Runs `body` on its own fresh `:memory:` database, closed afterward. */
  readonly withMemory: <A>(body: (database: LibsqlDatabase) => A | Promise<A>) => Promise<A>;
}

/** The engine of this test process, configured from `env`. */
export const nativeEngine = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  load: BindingsLoader = loadBindings,
): NativeEngine => {
  const config = resolveEngineConfig(env);
  const off = (): Promise<never> =>
    Promise.reject(new Error(config.kind === "off" ? config.reason : ""));
  return {
    bindings: () => (config.kind === "off" ? off() : bindings(load)),
    config,
    skip: config.kind === "off" ? config.reason : false,
    withFile: (body) =>
      config.kind === "off"
        ? off()
        : withTarget((path) => withDatabase(path, (database) => body(database, path), load)),
    withMemory: (body) => (config.kind === "off" ? off() : withDatabase(":memory:", body, load)),
  };
};
