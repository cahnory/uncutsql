// Native PostgreSQL server for tests only (ADR 0003, Decision 6). One embedded PostgreSQL 18.7
// cluster per test process, listening only on a Unix socket in a fresh temporary directory, and a
// fresh database created from template0 for every check. `src/` never imports this file, `pg` or
// `embedded-postgres`.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { promisify } from "node:util";

import pg from "pg";

/** `server_version_num` of the pinned server. Change it together with the `embedded-postgres` pin. */
export const pinnedVersionNum = "180007";

/** How the native tests reach a server, read from the environment. */
export type ServerConfig =
  | { readonly kind: "embedded" }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "off"; readonly reason: string };

export const offReason =
  "UNCUTSQL_POSTGRES=off: native PostgreSQL tests are disabled (unset it to run them)";

/**
 * `UNCUTSQL_POSTGRES=off` skips the native tests, `UNCUTSQL_POSTGRES_URL` selects an external
 * server, and the embedded server is the default. Any other value of `UNCUTSQL_POSTGRES` and a URL
 * that is not `postgres:` or `postgresql:` are configuration errors.
 */
export const resolveServerConfig = (
  env: Readonly<Record<string, string | undefined>>,
): ServerConfig => {
  const mode = env["UNCUTSQL_POSTGRES"]?.trim() ?? "";
  if (mode === "off") {
    return { kind: "off", reason: offReason };
  }
  if (mode !== "") {
    throw new Error(`UNCUTSQL_POSTGRES must be "off" or unset, got ${JSON.stringify(mode)}`);
  }
  const url = env["UNCUTSQL_POSTGRES_URL"]?.trim() ?? "";
  if (url === "") {
    return { kind: "embedded" };
  }
  if (!URL.canParse(url) || !["postgres:", "postgresql:"].includes(new URL(url).protocol)) {
    throw new Error(
      `UNCUTSQL_POSTGRES_URL must be a postgres:// or postgresql:// URL, got ${JSON.stringify(url)}`,
    );
  }
  return { kind: "external", url };
};

const describe = (cause: unknown): string =>
  cause instanceof Error
    ? cause.message
    : cause === undefined
      ? "no error reported"
      : String(cause);

/** The error of a server that cannot start, with the underlying error and the remedy. */
export const serverUnavailable = (cause: unknown, log: readonly string[] = []): Error =>
  new Error(
    [
      `The embedded PostgreSQL 18.7 server could not start: ${describe(cause)}`,
      ...(log.length > 0 ? ["Server output (last lines):", ...log.slice(-20)] : []),
      "Remedy: run `pnpm install` so that embedded-postgres and its @embedded-postgres/<os>-<cpu>",
      "package are installed, and check that the platform package is listed under `allowBuilds` in",
      "pnpm-workspace.yaml so that its postinstall (hydrate-symlinks.js) runs. Without a binary for",
      "this platform, set UNCUTSQL_POSTGRES_URL=postgres://… to a PostgreSQL 18.7 server, or",
      "UNCUTSQL_POSTGRES=off to skip the native tests.",
    ].join("\n"),
    { cause },
  );

/** A running server: how to connect to one of its databases, and how to stop it. */
export interface Cluster {
  /** The database the harness connects to in order to create and drop test databases. */
  readonly adminDatabase: string;
  readonly connection: (database: string) => pg.ClientConfig;
  /** The directory holding the data and the socket, for the embedded server. */
  readonly directory?: string;
  readonly startupMs: number;
  readonly stop: () => Promise<void>;
  /** A `postgresql://` URI of one database: the cluster socket, or the external server. */
  readonly url: (database: string) => string;
}

/** The constructor of the `embedded-postgres` server, loaded only when the embedded server runs. */
export type EmbeddedLoader = () => Promise<typeof import("embedded-postgres").default>;

const loadEmbedded: EmbeddedLoader = async () => (await import("embedded-postgres")).default;

/** The socket port: with `listen_addresses = ''` it only names the socket file. */
const socketPort = 5432;

const run = promisify(execFile);

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * The ids of the System V shared memory segments in `listing` (the output of macOS `ipcs -mop`:
 * T ID KEY MODE OWNER GROUP NATTCH CPID LPID) that belong to `owner`, have no process attached and
 * whose creator has exited. A segment still being set up has its creator alive, so a cluster
 * starting in a parallel test process is never touched.
 */
export const orphanedSegments = (
  listing: string,
  owner: string,
  alive: (pid: number) => boolean = processAlive,
): string[] =>
  listing.split("\n").flatMap((line) => {
    const [type, id, , , segmentOwner, , attached, creator] = line.trim().split(/\s+/);
    return type === "m" &&
      id !== undefined &&
      segmentOwner === owner &&
      attached === "0" &&
      creator !== undefined &&
      /^\d+$/.test(creator) &&
      !alive(Number(creator))
      ? [id]
      : [];
  });

/**
 * Removes the shared memory segments left by PostgreSQL servers that were killed instead of stopped
 * (a test process killed on a timeout, for instance). macOS allows 32 segments by default, so a few
 * leftovers make every later server fail with `shmget: No space left on device`. Best effort: macOS
 * only (Linux allows thousands), and a failure leaves the start to report its own error.
 */
const removeOrphanedSegments = async (): Promise<void> => {
  if (process.platform !== "darwin") {
    return;
  }
  try {
    const { stdout } = await run("ipcs", ["-mop"]);
    const ids = orphanedSegments(stdout, userInfo().username);
    if (ids.length > 0) {
      await run(
        "ipcrm",
        ids.flatMap((id) => ["-m", id]),
      );
    }
  } catch {
    // Another process may have removed one first; the start reports any remaining shortage.
  }
};

/**
 * Initializes a cluster (UTF-8, `C` locale, trust authentication) in a fresh directory under
 * `os.tmpdir()` and starts it on a Unix socket in that directory only. A failure removes the
 * directory and reports `serverUnavailable`.
 */
export const startEmbedded = async (load: EmbeddedLoader = loadEmbedded): Promise<Cluster> => {
  const started = performance.now();
  await removeOrphanedSegments();
  const directory = await mkdtemp(join(tmpdir(), "uncutsql-pg-"));
  const log: string[] = [];
  const record = (message: unknown) => {
    log.push(...String(message).trimEnd().split("\n"));
  };
  let server: InstanceType<Awaited<ReturnType<EmbeddedLoader>>> | undefined;
  const remove = () => rm(directory, { force: true, recursive: true });
  try {
    const EmbeddedPostgres = await load();
    server = new EmbeddedPostgres({
      // `trust` is a valid initdb method that the package's type omits.
      authMethod: "trust" as "password",
      databaseDir: join(directory, "data"),
      initdbFlags: ["--encoding=UTF8", "--locale=C"],
      onError: record,
      onLog: record,
      password: "unused",
      persistent: false,
      port: socketPort,
      postgresFlags: ["-c", "listen_addresses=", "-k", directory],
      user: "postgres",
    });
    await server.initialise();
    await server.start();
  } catch (cause) {
    await server?.stop().catch(() => undefined);
    await remove();
    throw serverUnavailable(cause, log);
  }
  const running = server;
  return {
    adminDatabase: "postgres",
    connection: (database) => ({ database, host: directory, port: socketPort, user: "postgres" }),
    directory,
    startupMs: performance.now() - started,
    stop: async () => {
      await running.stop();
      await remove();
    },
    url: (database) => {
      const params = new URLSearchParams({ host: directory, port: String(socketPort) });
      params.set("user", "postgres");
      return `postgresql:///${encodeURIComponent(database)}?${params}`;
    },
  };
};

/** An external server: databases are reached by replacing the path of the URL. */
export const externalCluster = (url: string): Cluster => {
  const base = new URL(url);
  const adminDatabase = decodeURIComponent(base.pathname.slice(1)) || "postgres";
  const databaseUrl = (database: string) => {
    const target = new URL(base);
    target.pathname = `/${encodeURIComponent(database)}`;
    return target.href;
  };
  return {
    adminDatabase,
    connection: (database) => ({ connectionString: databaseUrl(database) }),
    startupMs: 0,
    stop: async () => {},
    url: databaseUrl,
  };
};

/** The native server of a test file. */
export interface NativeServer {
  /** Starts the server on first use (once per process) and returns it. */
  readonly cluster: () => Promise<Cluster>;
  readonly config: ServerConfig;
  /** The `skip` option of every native test: the reason when disabled, `false` otherwise. */
  readonly skip: string | false;
  /** Runs `body` connected to a fresh database created from template0, dropped afterward. */
  readonly withDatabase: <A>(body: (client: pg.Client) => Promise<A>) => Promise<A>;
}

let databases = 0;

const connect = async (config: pg.ClientConfig): Promise<pg.Client> => {
  const client = new pg.Client(config);
  await client.connect();
  return client;
};

const admin = async <A>(cluster: Cluster, body: (client: pg.Client) => Promise<A>): Promise<A> => {
  const client = await connect(cluster.connection(cluster.adminDatabase));
  try {
    return await body(client);
  } finally {
    await client.end();
  }
};

/**
 * The server of this test process, configured from `env`. The embedded cluster starts on first
 * use and is stopped, and its directory deleted, in `after`.
 */
export const nativeServer = (env: Readonly<Record<string, string | undefined>> = process.env) => {
  const config = resolveServerConfig(env);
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
  const withDatabase = async <A>(body: (client: pg.Client) => Promise<A>): Promise<A> => {
    const running = await cluster();
    databases += 1;
    const name = `uncutsql_test_${process.pid}_${databases}`;
    await admin(running, (client) =>
      client.query(
        `CREATE DATABASE ${client.escapeIdentifier(name)} TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LOCALE 'C'`,
      ),
    );
    try {
      const client = await connect(running.connection(name));
      try {
        return await body(client);
      } finally {
        await client.end();
      }
    } finally {
      await admin(running, (client) =>
        client.query(`DROP DATABASE ${client.escapeIdentifier(name)} WITH (FORCE)`),
      );
    }
  };
  return {
    cluster,
    config,
    skip: config.kind === "off" ? config.reason : false,
    withDatabase,
  } satisfies NativeServer;
};
