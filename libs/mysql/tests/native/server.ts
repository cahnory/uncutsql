// Native server for tests only (ADR 0009, Decision 7). One server per test process, started from the
// pinned cached tree of a `Distribution`, listening only on a Unix socket in a fresh temporary
// directory, and a fresh database for every check. `nativeTesting(distribution)` builds the harness
// of a distribution; the bare exports are those of MySQL 8.4.13.1. `src/` never imports this file or
// `mysql2`.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import mysql2 from "mysql2/promise";
import type { Connection, ConnectionOptions, RowDataPacket } from "mysql2/promise";

import { downloader, mysql, pinnedVersion, runCommand, serverVersion } from "./download.ts";
import type { Distribution } from "./download.ts";

export { pinnedVersion, serverVersion };
export type {
  Command,
  Distribution,
  DownloadOptions,
  PinnedArchive,
  ServerPaths,
  SourceBuild,
  SourceBuildPaths,
} from "./download.ts";
export { currentPlatform, downloader, runCommand } from "./download.ts";

/** How the native tests reach a server, read from the environment. */
export type ServerConfig =
  | { readonly kind: "embedded" }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "off"; readonly reason: string };

/** A running server: how to connect to it, and how to stop it. */
export interface Cluster {
  /** The server tree in the cache, for the embedded server. */
  readonly cacheDirectory?: string;
  /** The connection options of the server, with `database` as the default database if given. */
  readonly connection: (database?: string) => ConnectionOptions;
  /** The directory holding the data, the socket and the log, for the embedded server. */
  readonly directory?: string;
  /** The socket path, for the embedded server. */
  readonly socket?: string;
  readonly startupMs: number;
  readonly stop: () => Promise<void>;
  /** The driver target of `database` (ADR 0010 Decision 7, Harness reuse). */
  readonly target: (database: string) => string;
}

/** Returns the base directory of the server binaries: the pinned archive by default. */
export type EmbeddedLoader = () => Promise<string>;

export interface EmbeddedOptions {
  readonly load?: EmbeddedLoader;
  /** Bound on the wait for the first successful connection, 60 s by default. */
  readonly timeoutMs?: number;
}

/** The native server of a test file. */
export interface NativeServer {
  /** Starts the server on first use (once per process) and returns it. */
  readonly cluster: () => Promise<Cluster>;
  readonly config: ServerConfig;
  /** The `skip` option of every native test: the reason when disabled, `false` otherwise. */
  readonly skip: string | false;
  /** The driver target of `database` on this server, which it starts on first use. */
  readonly target: (database: string) => Promise<string>;
  /**
   * Runs `body` connected to a fresh database as the default database. Afterwards it drops that
   * database and every database that appeared during the check.
   */
  readonly withDatabase: <A>(body: (client: Connection) => Promise<A>) => Promise<A>;
  /**
   * Runs `body` with the driver target of a fresh, empty database, with `withDatabase`'s cleanup.
   * With `skip`, it gives the conformance suite's `NativeTargets`.
   */
  readonly withTarget: <A>(body: (target: string) => Promise<A>) => Promise<A>;
}

/** The harness of one distribution. */
export interface NativeTesting {
  /** An external server: `<scheme>://user[:password]@host[:port]`. */
  readonly externalCluster: (url: string) => Cluster;
  /**
   * The server of this test process, configured from `env`. The embedded server starts on first
   * use and is stopped, and its directory deleted, in `after`.
   */
  readonly nativeServer: (env?: Readonly<Record<string, string | undefined>>) => NativeServer;
  /** The skip reason of `<off variable>=off`. */
  readonly offReason: string;
  /**
   * `<off variable>=off` skips the native tests, `<url variable>` selects an external server, and
   * the embedded server is the default. Any other value of the off variable and a URL that is not
   * `<scheme>://user[:password]@host[:port]` are configuration errors.
   */
  readonly resolveServerConfig: (env: Readonly<Record<string, string | undefined>>) => ServerConfig;
  /** The error of a server that cannot start, with the underlying error and the remedy. */
  readonly serverUnavailable: (cause: unknown, log?: readonly string[]) => Error;
  /**
   * Initializes a data directory in a fresh directory under `os.tmpdir()` and starts the server on
   * a Unix socket in that directory only. A failure kills the process, removes the directory and
   * reports `serverUnavailable`.
   */
  readonly startEmbedded: (options?: EmbeddedOptions) => Promise<Cluster>;
}

const describe = (cause: unknown): string =>
  cause instanceof Error
    ? cause.message
    : cause === undefined
      ? "no error reported"
      : String(cause);

/** Options every connection passes (ADR 0009, Decision 7). */
const clientOptions = {
  // mysql2 otherwise adds IGNORE_SPACE to the session sql_mode.
  flags: ["-IGNORE_SPACE"],
  multipleStatements: true,
} as const satisfies ConnectionOptions;

const exitOf = (child: ChildProcess): Promise<number | null> =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise((resolve) => child.once("exit", (code) => resolve(code)));

const lastLines = async (file: string): Promise<string[]> =>
  (await readFile(file, "utf8").catch(() => "")).trimEnd().split("\n").filter(Boolean).slice(-20);

let databases = 0;

/** A backtick-quoted identifier. */
export const quoteName = (name: string): string => `\`${name.replaceAll("`", "``")}\``;

const withClient = async <A>(
  options: ConnectionOptions,
  body: (client: Connection) => Promise<A>,
): Promise<A> => {
  const client = await mysql2.createConnection(options);
  try {
    return await body(client);
  } finally {
    await client.end();
  }
};

const showDatabases = async (client: Connection): Promise<Set<string>> => {
  const [rows] = await client.query<RowDataPacket[]>("SHOW DATABASES");
  return new Set(rows.map((row) => String(Object.values(row)[0])));
};

export const nativeTesting = (distribution: Distribution): NativeTesting => {
  const { env, name, remedy, urlScheme, version } = distribution;
  const daemon = basename(distribution.serverBinary);
  const offReason = `${env.off}=off: native ${name} tests are disabled (unset it to run them)`;
  const urlShape = `${urlScheme}://user[:password]@host[:port]`;

  const resolveServerConfig = (
    variables: Readonly<Record<string, string | undefined>>,
  ): ServerConfig => {
    const mode = variables[env.off]?.trim() ?? "";
    if (mode === "off") {
      return { kind: "off", reason: offReason };
    }
    if (mode !== "") {
      throw new Error(`${env.off} must be "off" or unset, got ${JSON.stringify(mode)}`);
    }
    const url = variables[env.url]?.trim() ?? "";
    if (url === "") {
      return { kind: "embedded" };
    }
    const parsed = URL.canParse(url) ? new URL(url) : undefined;
    if (
      parsed === undefined ||
      parsed.protocol !== `${urlScheme}:` ||
      parsed.username === "" ||
      parsed.hostname === "" ||
      !["", "/"].includes(parsed.pathname) ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new Error(`${env.url} must be ${urlShape}, got ${JSON.stringify(url)}`);
    }
    return { kind: "external", url };
  };

  const serverUnavailable = (cause: unknown, log: readonly string[] = []): Error => {
    // Downloader errors already end with the remedy.
    const message = describe(cause).replace(`\n${remedy}`, "");
    return new Error(
      [
        `The embedded ${name} ${version} server could not start: ${message}`,
        ...(log.length > 0 ? ["Server output (last lines):", ...log.slice(-20)] : []),
        remedy,
      ].join("\n"),
      { cause },
    );
  };

  const loadEmbedded: EmbeddedLoader = () => downloader(distribution).ensureServer();

  const startEmbedded = async (options: EmbeddedOptions = {}): Promise<Cluster> => {
    const started = performance.now();
    const directory = await mkdtemp(join(tmpdir(), `${distribution.cacheName}-`));
    const datadir = join(directory, "data");
    const socket = join(directory, `${daemon}.sock`);
    const logFile = join(directory, `${daemon}.log`);
    const pidFile = join(directory, `${daemon}.pid`);
    const log: string[] = [];
    const remove = () => rm(directory, { force: true, recursive: true });
    const connection = (database?: string): ConnectionOptions => ({
      ...clientOptions,
      socketPath: socket,
      user: "root",
      ...(database === undefined ? {} : { database }),
    });
    let child: ChildProcess | undefined;
    let basedir: string | undefined;
    try {
      basedir = await (options.load ?? loadEmbedded)();
      const paths = { basedir, datadir, directory, logFile, pidFile, socket };
      const init = distribution.initialize(paths);
      await runCommand(init.command, init.args, log);
      const start = distribution.start(paths);
      const server = spawn(start.command, start.args, { stdio: "ignore" });
      child = server;
      const spawnError = new Promise<never>((_, reject) => server.once("error", reject));
      spawnError.catch(() => undefined);
      const deadline = performance.now() + (options.timeoutMs ?? 60_000);
      for (;;) {
        if (server.exitCode !== null || server.signalCode !== null) {
          throw new Error(`${daemon} exited with code ${server.exitCode ?? server.signalCode}`);
        }
        try {
          const probe = await Promise.race([mysql2.createConnection(connection()), spawnError]);
          await probe.end();
          break;
        } catch (cause) {
          if (performance.now() > deadline) {
            throw new Error(
              `${daemon} did not accept a connection within the timeout: ${describe(cause)}`,
              { cause },
            );
          }
        }
        await sleep(200);
      }
    } catch (cause) {
      if (child !== undefined) {
        child.kill("SIGKILL");
        await exitOf(child);
      }
      log.push(...(await lastLines(logFile)));
      await remove();
      throw serverUnavailable(cause, log);
    }
    const running = child;
    return {
      ...(basedir === undefined ? {} : { cacheDirectory: basedir }),
      connection,
      directory,
      socket,
      startupMs: performance.now() - started,
      stop: async () => {
        const exited = exitOf(running);
        try {
          const client = await mysql2.createConnection(connection());
          await client.query("SHUTDOWN").finally(() => client.end().catch(() => undefined));
        } catch {
          running.kill("SIGTERM");
        }
        // An abortable timer, so that a prompt exit does not keep the process alive for 30 s.
        const timer = new AbortController();
        const timeout = sleep(30_000, undefined, { signal: timer.signal }).then(
          () => running.kill("SIGKILL"),
          () => undefined,
        );
        await Promise.race([exited, timeout]);
        await exited;
        timer.abort();
        await remove();
      },
      target: (database) =>
        `${urlScheme}://root@localhost/${encodeURIComponent(database)}?${new URLSearchParams({ socket })}`,
    };
  };

  const externalCluster = (url: string): Cluster => {
    const base = new URL(url);
    return {
      connection: (database) => ({
        ...clientOptions,
        host: base.hostname,
        password: decodeURIComponent(base.password),
        port: base.port === "" ? 3306 : Number(base.port),
        user: decodeURIComponent(base.username),
        ...(database === undefined ? {} : { database }),
      }),
      startupMs: 0,
      stop: async () => {},
      target: (database) => {
        const target = new URL(base);
        target.pathname = `/${encodeURIComponent(database)}`;
        return target.href;
      },
    };
  };

  const nativeServer = (
    variables: Readonly<Record<string, string | undefined>> = process.env,
  ): NativeServer => {
    const config = resolveServerConfig(variables);
    let started: Promise<Cluster> | undefined;
    const cluster = (): Promise<Cluster> => {
      if (config.kind === "off") {
        return Promise.reject(new Error(config.reason));
      }
      started ??=
        config.kind === "embedded" ? startEmbedded() : Promise.resolve(externalCluster(config.url));
      return started;
    };
    after(async () => {
      const running = await started?.catch(() => undefined);
      await running?.stop();
    });
    const withFreshDatabase = async <A>(
      body: (running: Cluster, database: string) => Promise<A>,
    ): Promise<A> => {
      const running = await cluster();
      databases += 1;
      const database = `uncutsql_${process.pid}_${databases}`;
      const before = await withClient(running.connection(), async (client) => {
        const existing = await showDatabases(client);
        await client.query(`CREATE DATABASE ${quoteName(database)}`);
        return existing;
      });
      try {
        return await body(running, database);
      } finally {
        await withClient(running.connection(), async (client) => {
          const created = [...(await showDatabases(client))].filter((db) => !before.has(db));
          for (const db of new Set([database, ...created])) {
            await client.query(`DROP DATABASE IF EXISTS ${quoteName(db)}`);
          }
        });
      }
    };
    const withDatabase = <A>(body: (client: Connection) => Promise<A>): Promise<A> =>
      withFreshDatabase((running, database) => withClient(running.connection(database), body));
    const withTarget = <A>(body: (target: string) => Promise<A>): Promise<A> =>
      withFreshDatabase((running, database) => body(running.target(database)));
    return {
      cluster,
      config,
      skip: config.kind === "off" ? config.reason : false,
      target: async (database) => (await cluster()).target(database),
      withDatabase,
      withTarget,
    };
  };

  return {
    externalCluster,
    nativeServer,
    offReason,
    resolveServerConfig,
    serverUnavailable,
    startEmbedded,
  };
};

export const {
  externalCluster,
  nativeServer,
  offReason,
  resolveServerConfig,
  serverUnavailable,
  startEmbedded,
} = nativeTesting(mysql);
