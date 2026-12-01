// Native DuckDB engine for tests only (ADR 0013, Decision 1). DuckDB is a library: every check
// opens its own in-memory instance with extension autoloading and autoinstalling disabled, and
// closes it afterward, so two checks never share an instance. There is no server, port or URL
// mode. `src/` never imports this file or `@duckdb/node-api`.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DuckDBConnection } from "@duckdb/node-api";

/** `version()` of the pinned engine. Change it together with the `@duckdb/node-api` pin. */
export const pinnedVersion = "v2.0.1";

/** How the native tests run, read from the environment. */
export type EngineConfig =
  | { readonly kind: "in-process" }
  | { readonly kind: "off"; readonly reason: string };

export const offReason =
  "UNCUTSQL_DUCKDB=off: native DuckDB tests are disabled (unset it to run them)";

/**
 * `UNCUTSQL_DUCKDB=off` skips the native tests, and the in-process engine is the default. Any
 * other value of `UNCUTSQL_DUCKDB` is a configuration error.
 */
export const resolveEngineConfig = (
  env: Readonly<Record<string, string | undefined>>,
): EngineConfig => {
  const mode = env["UNCUTSQL_DUCKDB"]?.trim() ?? "";
  if (mode === "off") {
    return { kind: "off", reason: offReason };
  }
  if (mode !== "") {
    throw new Error(`UNCUTSQL_DUCKDB must be "off" or unset, got ${JSON.stringify(mode)}`);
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
      `The DuckDB 2.0.1 bindings (@duckdb/node-api 2.0.1-r.1) could not load: ${describe(cause)}`,
      "Remedy: reinstall with `pnpm install` so that @duckdb/node-bindings and its",
      "@duckdb/node-bindings-<os>-<cpu> optional dependency for this platform are installed",
      "(optional dependencies must not be omitted), or set UNCUTSQL_DUCKDB=off to skip the native",
      "tests.",
    ].join("\n"),
    { cause },
  );

/** The `@duckdb/node-api` module, loaded only when a native check runs. */
export type BindingsLoader = () => Promise<typeof import("@duckdb/node-api")>;

export const loadBindings: BindingsLoader = () => import("@duckdb/node-api");

/** The options of every instance: a fixture never loads or downloads an extension (P15). */
export const instanceOptions: Readonly<Record<string, string>> = {
  autoinstall_known_extensions: "false",
  autoload_known_extensions: "false",
};

/** Loads the bindings, reporting `bindingsUnavailable` on failure. */
export const bindings = async (
  load: BindingsLoader = loadBindings,
): Promise<typeof import("@duckdb/node-api")> => {
  try {
    return await load();
  } catch (cause) {
    throw bindingsUnavailable(cause);
  }
};

/**
 * Runs `body` connected to a fresh `:memory:` instance opened with `instanceOptions`, then closes
 * the connection and the instance.
 */
export const withInstance = async <A>(
  body: (connection: DuckDBConnection) => Promise<A>,
  load: BindingsLoader = loadBindings,
): Promise<A> => {
  const { DuckDBInstance } = await bindings(load);
  const instance = await DuckDBInstance.create(":memory:", { ...instanceOptions });
  try {
    const connection = await instance.connect();
    try {
      return await body(connection);
    } finally {
      connection.closeSync();
    }
  } finally {
    instance.closeSync();
  }
};

/** The database file a driver test uses in `directory`. */
export const target = (directory: string): string => join(directory, "target.duckdb");

/**
 * Runs `body` with `target(directory)` of a fresh directory under the system temporary directory,
 * then removes the directory. The directory is a real path, as DuckDB reports paths resolved.
 */
export const withTarget = async <A>(body: (path: string) => Promise<A>): Promise<A> => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "uncutsql-duckdb-target-")));
  try {
    return await body(target(directory));
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

/** The native engine of a test file. */
export interface NativeEngine {
  readonly config: EngineConfig;
  /** The `skip` option of every native test: the reason when disabled, `false` otherwise. */
  readonly skip: string | false;
  /** Runs `body` on its own fresh in-memory instance, closed afterward. */
  readonly withInstance: <A>(body: (connection: DuckDBConnection) => Promise<A>) => Promise<A>;
}

/** The engine of this test process, configured from `env`. */
export const nativeEngine = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  load: BindingsLoader = loadBindings,
): NativeEngine => {
  const config = resolveEngineConfig(env);
  return {
    config,
    skip: config.kind === "off" ? config.reason : false,
    withInstance: (body) =>
      config.kind === "off" ? Promise.reject(new Error(config.reason)) : withInstance(body, load),
  };
};
