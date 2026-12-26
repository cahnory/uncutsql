// Native server for tests only (ADR 0009, Decision 7). One server per test process, started from the
// pinned cached tree of a `Distribution`, listening only on a Unix socket in a fresh temporary
// directory, and a fresh database for every check. `nativeTesting(distribution)` builds the harness
// of a distribution; the bare exports are those of MySQL 8.4.13.1. `src/` never imports this file or
// `mysql2`.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import mysql2 from "mysql2/promise";
import type { Connection, ConnectionOptions, RowDataPacket } from "mysql2/promise";

import { downloader, mysql, pinnedVersion, runCommand, serverVersion } from "./download.ts";
import type { Command, Distribution } from "./download.ts";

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

/** Extended start options for the MySQL coverage harness; shared defaults are unchanged. */
export interface MysqlEmbeddedOptions extends EmbeddedOptions {
  /** Arguments appended to the distribution's start command, never to initialization. */
  readonly args?: readonly string[];
  /** An initialized, stopped datadir to copy instead of running Distribution.initialize. */
  readonly copyDatadir?: string;
  /**
   * TEST-ONLY hook: arguments appended to the datadir initialization command, for settings mysqld
   * persists into the datadir and refuses to start without — `lower_case_table_names` above all.
   * Pass the same arguments in `args` so initialization and startup agree; `SET GLOBAL` is not a
   * substitute, because the setting is fixed at initialization. Undefined leaves the
   * distribution's initialization args untouched, byte for byte.
   */
  readonly initializeArgs?: readonly string[];
  /** Restart mysqld after RESTART's exit code 16, with MYSQLD_PARENT_PID set to this process. */
  readonly superviseRestart?: boolean;
}

export interface StopOptions {
  /** Require the probe to have left the server live, or to have stopped it before cleanup. */
  readonly expect?: "exit" | "live";
  /** Remove the server directory after stopping; true by default. */
  readonly remove?: boolean;
}

/** The embedded MySQL server, including the datadir used as a template. */
export interface MysqlCluster extends Cluster {
  readonly datadir: string;
  readonly directory: string;
  /** The number of exit-code-16 restarts supervised since startup. */
  readonly restartCount: () => number;
  readonly stop: (options?: StopOptions) => Promise<void>;
  /** The definitive mysqld exit; a supervised RESTART exit is not definitive. */
  readonly waitForExit: () => Promise<number | null>;
}

export type StartMysqlEmbedded = (options?: MysqlEmbeddedOptions) => Promise<MysqlCluster>;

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

const exitOf = (child: ChildProcess): Promise<number | null> => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.exitCode);
  }
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
      return;
    }
    let settled = false;
    const done = (code: number | null) => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    };
    child.once("exit", done);
    child.once("close", done);
  });
};

const timeoutMarker: unique symbol = Symbol("timeout");
const exitMarker: unique symbol = Symbol("exit");

interface ProcessGeneration {
  readonly child: ChildProcess;
  readonly exited: Promise<number | null>;
  readonly resolveExit: (code: number | null) => void;
}

const within = async <A>(
  operation: Promise<A>,
  milliseconds: number,
  onTimeout: () => void,
): Promise<A | typeof timeoutMarker> => {
  const controller = new AbortController();
  const timer: Promise<typeof timeoutMarker> = sleep(milliseconds, undefined, {
    signal: controller.signal,
  }).then(
    (): typeof timeoutMarker => {
      onTimeout();
      return timeoutMarker;
    },
    (): typeof timeoutMarker => timeoutMarker,
  );
  try {
    return await Promise.race<A | typeof timeoutMarker>([operation, timer]);
  } finally {
    controller.abort();
  }
};

const reapChild = async (child: ChildProcess, milliseconds: number): Promise<void> => {
  const result = await within(exitOf(child), milliseconds, () => {});
  if (result === timeoutMarker) {
    throw new Error(`child process did not exit within ${milliseconds} ms`);
  }
};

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

  const startEmbedded = async (options: MysqlEmbeddedOptions = {}): Promise<MysqlCluster> => {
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
    let generation: ProcessGeneration | undefined;
    let basedir: string | undefined;
    let restartCount = 0;
    let stopping = false;
    let definitiveExit: { readonly code: number | null } | undefined;
    let resolveFinalExit: (code: number | null) => void = () => {};
    const finalExit = new Promise<number | null>((resolve) => {
      resolveFinalExit = resolve;
    });
    let failFinal: (error: unknown) => void = () => {};
    const finalFailure = new Promise<never>((_, reject) => {
      failFinal = reject;
    });
    finalFailure.catch(() => undefined);
    const waitForExit = () => Promise.race([finalExit, finalFailure]);
    const launch = (start: Command, args: readonly string[]): ProcessGeneration => {
      const server = spawn(start.command, args, {
        stdio: "ignore",
        ...(options.superviseRestart === true
          ? { env: { ...process.env, MYSQLD_PARENT_PID: String(process.pid) } }
          : {}),
      });
      let resolveExit: (code: number | null) => void = () => {};
      const exited = new Promise<number | null>((resolve) => {
        resolveExit = resolve;
      });
      const current = { child: server, exited, resolveExit };
      generation = current;
      let spawned = false;
      let exitSeen = false;
      const onExit = (code: number | null) => {
        if (exitSeen) {
          return;
        }
        exitSeen = true;
        current.resolveExit(code);
        if (!spawned) {
          failFinal(new Error(`${daemon} closed before spawn with code ${String(code)}`));
          return;
        }
        if (options.superviseRestart === true && code === 16 && !stopping) {
          restartCount += 1;
          try {
            launch(start, args);
          } catch (error) {
            failFinal(error);
          }
        } else {
          definitiveExit = { code };
          resolveFinalExit(code);
        }
      };
      server.once("spawn", () => {
        spawned = true;
      });
      server.on("error", (error) => {
        log.push(`${daemon} process error: ${describe(error)}`);
        if (!spawned) {
          failFinal(error);
          current.resolveExit(null);
        }
      });
      server.once("exit", onExit);
      server.once("close", onExit);
      return current;
    };
    try {
      basedir = await (options.load ?? loadEmbedded)();
      const paths = { basedir, datadir, directory, logFile, pidFile, socket };
      if (options.copyDatadir === undefined) {
        const init = distribution.initialize(paths);
        if (options.initializeArgs === undefined) {
          // Default path: the distribution's args array itself, byte-identical to every caller
          // before the test-only initialization-args hook existed.
          await runCommand(init.command, init.args, log);
        } else {
          await runCommand(init.command, [...init.args, ...options.initializeArgs], log);
        }
      } else {
        await cp(options.copyDatadir, datadir, { recursive: true });
      }
      const start = distribution.start(paths);
      const args = [...start.args, ...(options.args ?? [])];
      const server = launch(start, args).child;
      let startupProcessError: unknown;
      const spawnError = new Promise<never>((_, reject) => {
        server.once("error", (error) => {
          startupProcessError = error;
          reject(error);
        });
      });
      spawnError.catch(() => undefined);
      const deadline = performance.now() + (options.timeoutMs ?? 60_000);
      for (;;) {
        if (startupProcessError !== undefined) {
          throw startupProcessError;
        }
        if (server.exitCode !== null || server.signalCode !== null) {
          throw new Error(`${daemon} exited with code ${server.exitCode ?? server.signalCode}`);
        }
        try {
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            throw new Error(`${daemon} did not accept a connection within the timeout`);
          }
          const pending = mysql2.createConnection(connection());
          const probe = await within(Promise.race([pending, spawnError]), remaining, () => {
            void pending.then(
              (late) => late.destroy(),
              () => undefined,
            );
          });
          if (probe === timeoutMarker) {
            throw new Error(`${daemon} did not accept a connection within the timeout`);
          }
          probe.destroy();
          break;
        } catch (cause) {
          if (startupProcessError !== undefined) {
            throw startupProcessError;
          }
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
      stopping = true;
      const child = generation?.child;
      let reapFailed = false;
      if (child !== undefined) {
        child.kill("SIGKILL");
        try {
          await reapChild(child, 5_000);
        } catch (error) {
          reapFailed = true;
          log.push(describe(error));
        }
      }
      log.push(...(await lastLines(logFile)));
      if (!reapFailed) {
        await remove();
      }
      throw serverUnavailable(cause, log);
    }
    if (generation === undefined) {
      await remove();
      throw serverUnavailable(new Error("mysqld was not spawned"));
    }
    return {
      ...(basedir === undefined ? {} : { cacheDirectory: basedir }),
      connection,
      datadir,
      directory,
      restartCount: () => restartCount,
      socket,
      startupMs: performance.now() - started,
      stop: async (stopOptions: StopOptions = {}) => {
        const current = generation;
        if (current === undefined) {
          return;
        }
        const child = current.child;
        const exitBeforeStop =
          definitiveExit !== undefined || child.exitCode !== null || child.signalCode !== null;
        stopping = true;
        let terminationIssued = false;
        let exitBeforeTermination = exitBeforeStop;
        void current.exited.then(() => {
          if (!terminationIssued) {
            exitBeforeTermination = true;
          }
        });
        const raceExit = <A>(operation: Promise<A>): Promise<A | typeof exitMarker> =>
          Promise.race<A | typeof exitMarker>([
            operation,
            current.exited.then((): typeof exitMarker => exitMarker),
          ]);
        const deadline = performance.now() + 30_000;
        const remaining = () => Math.max(1, deadline - performance.now());
        let client: Connection | undefined;
        let failure: unknown;
        let operationFailure: Error | undefined;
        let reaped = false;
        let timedOut = false;
        const kill = (signal: "SIGKILL" | "SIGTERM") => {
          if (
            !terminationIssued &&
            (definitiveExit !== undefined || child.exitCode !== null || child.signalCode !== null)
          ) {
            exitBeforeTermination = true;
          }
          terminationIssued = true;
          child.kill(signal);
        };
        try {
          const pending = mysql2.createConnection(connection());
          const connected = await within(raceExit(pending), remaining(), () => {
            timedOut = true;
            operationFailure = new Error(`${daemon} did not stop within 30 s`);
            void pending.then(
              (late) => late.destroy(),
              () => undefined,
            );
            kill("SIGKILL");
          });
          if (connected !== timeoutMarker && connected !== exitMarker) {
            client = connected;
            terminationIssued = true;
            const query = client.query("SHUTDOWN");
            await within(raceExit(query), remaining(), () => {
              timedOut = true;
              operationFailure = new Error(`${daemon} did not stop within 30 s`);
              client?.destroy();
              kill("SIGKILL");
            });
          }
        } catch (error) {
          if (operationFailure === undefined) {
            kill("SIGTERM");
          } else {
            failure = error;
          }
        }
        try {
          let reap = await within(current.exited, timedOut ? 5_000 : remaining(), () => {
            if (!timedOut) {
              kill("SIGKILL");
            }
          });
          if (reap === timeoutMarker && !timedOut) {
            reap = await within(current.exited, 5_000, () => {});
          }
          if (reap === timeoutMarker) {
            failure = new Error(`${daemon} did not exit after SIGKILL`);
          } else {
            reaped = true;
            if (operationFailure !== undefined) {
              failure = operationFailure;
            }
            if (stopOptions.expect === "live" && exitBeforeTermination) {
              failure = new Error(`${daemon} exited before stop-induced termination`);
            }
            if (stopOptions.expect === "exit" && !exitBeforeStop) {
              failure = new Error(`${daemon} had not exited before cleanup`);
            }
          }
        } catch (error) {
          failure = error;
        } finally {
          client?.destroy();
          if (reaped && (stopOptions.remove ?? true)) {
            await remove();
          }
        }
        if (failure !== undefined) {
          throw failure;
        }
      },
      target: (database) =>
        `${urlScheme}://root@localhost/${encodeURIComponent(database)}?${new URLSearchParams({ socket })}`,
      waitForExit,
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

const mysqlTesting = nativeTesting(mysql);
export const { externalCluster, nativeServer, offReason, resolveServerConfig, serverUnavailable } =
  mysqlTesting;
export const startEmbedded = mysqlTesting.startEmbedded as StartMysqlEmbedded;
