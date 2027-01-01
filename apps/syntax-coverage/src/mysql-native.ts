// Native check of the MySQL catalog on a throwaway embedded 8.4.13.1 server. Every probe gets a
// fresh cov_db and session. Server-wide state is swept after each item and restored from a stopped
// template after a leak. ownServer probes run later, each on a disposable copy of that template.
// An item's setupStatements/cleanupStatements run statement by statement with an undo-truncation
// barrier (waitForUndoTruncation) after each and once before a cleanup array; string setup and
// cleanup run exactly as one query, as before. The report's dynamic loaders intentionally share
// this export name with postgresql-native.ts.
// fallow-ignore-file duplicate-export
import { Buffer } from "node:buffer";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

import mysql2 from "mysql2/promise";
import type { Connection, ConnectionOptions, ResultSetHeader, RowDataPacket } from "mysql2/promise";

import {
  pinnedVersion,
  quoteName,
  resolveServerConfig,
  serverVersion,
  startEmbedded,
} from "@uncutsql/mysql/native-testing";
import type { MysqlCluster } from "@uncutsql/mysql/native-testing";

import { nativeFileIdentity } from "./catalog.ts";
import type { Catalog, Item } from "./catalog.ts";
import { snapshotServer, stateDifferences } from "./mysql-state.ts";
import type { ServerSnapshot } from "./mysql-state.ts";

const database = "cov_db";
const defaultSqlMode =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";
const SERVER_STATUS_IN_TRANS = 0x0001;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const asError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));
const timeoutMarker: unique symbol = Symbol("timeout");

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

const closeClient = async (client: Connection | undefined): Promise<void> => {
  if (client === undefined) {
    return;
  }
  const result = await within(
    client.end().catch(() => undefined),
    5_000,
    () => client.destroy(),
  );
  if (result === timeoutMarker) {
    client.destroy();
  }
};

type InfileStreamFactory = NonNullable<ConnectionOptions["infileStreamFactory"]>;

const connectClient = (
  cluster: MysqlCluster,
  database?: string,
  milliseconds = 30_000,
  infileStreamFactory?: InfileStreamFactory,
): Promise<Connection | typeof timeoutMarker> => {
  const pending = mysql2.createConnection({
    ...cluster.connection(database),
    ...(infileStreamFactory === undefined ? {} : { infileStreamFactory }),
  });
  return within(pending, milliseconds, () => {
    void pending.then(
      (late) => late.destroy(),
      () => undefined,
    );
  });
};

export const connectionOrError = async (
  cluster: MysqlCluster,
  database?: string,
  infileStreamFactory?: InfileStreamFactory,
): Promise<Connection | Error> => {
  try {
    const client = await connectClient(cluster, database, 30_000, infileStreamFactory);
    return client === timeoutMarker
      ? new Error(`MySQL connection timed out after 30 s on ${cluster.socket}`)
      : client;
  } catch (error) {
    return asError(error);
  }
};

const spareDatabase = "cov_spare";
const spareTables = 12;
const spareColumns = 1000;
const spareCommentLength = 1024;
/** Free extents the `mysql` tablespace must have at the baseline. */
const minimumFreeExtents = 8;

/**
 * Leaves free extents in the template's `mysql` tablespace, which every copy inherits: purge of
 * dropped dictionary rows lags on a loaded machine, and a fresh tablespace then grows during the
 * sweep. Wide commented tables extend the file, dropping them frees their rows (InnoDB never
 * shrinks the file), and the slow shutdown that follows completes the purge.
 */
const addSpareRoom = async (cluster: MysqlCluster): Promise<string | undefined> => {
  const connected = await connectionOrError(cluster);
  if (connected instanceof Error) {
    return `template spare room: ${connected.message}`;
  }
  try {
    const comment = "x".repeat(spareCommentLength);
    const columns = Array.from(
      { length: spareColumns },
      (_, index) => `c${index} TINYINT COMMENT '${comment}'`,
    ).join(", ");
    await connected.query("SET SESSION sql_log_bin = 0");
    await connected.query(`CREATE DATABASE ${quoteName(spareDatabase)}`);
    for (let table = 0; table < spareTables; table += 1) {
      await connected.query(`CREATE TABLE ${quoteName(spareDatabase)}.t${table} (${columns})`);
    }
    await connected.query(`DROP DATABASE ${quoteName(spareDatabase)}`);
    await connected.query("SET GLOBAL innodb_fast_shutdown = 0");
    return undefined;
  } catch (error) {
    return `template spare room: ${message(error)}`;
  } finally {
    await closeClient(connected);
  }
};

/** A problem when the `mysql` tablespace lacks the spare room the sweep needs. */
export const spareRoomProblem = async (client: Connection): Promise<string | undefined> => {
  try {
    const [rows] = await client.query<RowDataPacket[]>(
      "SELECT FREE_EXTENTS AS freeExtents FROM INFORMATION_SCHEMA.FILES WHERE TABLESPACE_NAME = 'mysql'",
    );
    const free = Number(rows[0]?.["freeExtents"] ?? 0);
    return free >= minimumFreeExtents
      ? undefined
      : `the mysql tablespace has ${free} free extents at the baseline, fewer than ${minimumFreeExtents}`;
  } catch (error) {
    return `template spare room: ${message(error)}`;
  }
};

interface NativeCheck {
  readonly failures: readonly string[];
  /** The pinned release, not VERSION(), which is 8.4.13 for the 8.4.13.1 hotfix build. */
  readonly server: string;
}

export const transactionProblem = (expected: boolean, serverStatus: number): string | undefined => {
  const open = (serverStatus & SERVER_STATUS_IN_TRANS) !== 0;
  if (open === expected) {
    return undefined;
  }
  return open
    ? "the setup leaves a transaction open but oneDocument is not set"
    : "oneDocument is set but the setup leaves no transaction open";
};

/** Undo tablespaces still truncating after SET INACTIVE, by name (empty when none). */
const inactiveUndoTablespaces = async (client: Connection): Promise<string[]> => {
  const [rows] = await client.query<RowDataPacket[]>(
    "SELECT NAME FROM INFORMATION_SCHEMA.INNODB_TABLESPACES WHERE SPACE_TYPE = 'Undo' AND STATE = 'inactive'",
  );
  return rows.map((row) => String(row["NAME"]));
};

/**
 * Waits until no undo tablespace is still truncating. Proven on the pinned 8.4.13.1
 * (the 2026-12-19 native undo experiment): after ALTER UNDO TABLESPACE … SET INACTIVE the server truncates
 * asynchronously — DROP failed with errno 1529 ER_DROP_FILEGROUP_FAILED (MY-011825 "still being
 * truncated") while INFORMATION_SCHEMA.INNODB_TABLESPACES.STATE was 'inactive' at 0/103/503 ms,
 * and succeeded once STATE turned 'empty' at ~1003 ms. Polls every `pollMs` (100 ms by default)
 * up to `timeoutMs` (30 s by default); returns undefined once the barrier is clear, or a problem
 * naming the stuck tablespaces on timeout.
 */
export const waitForUndoTruncation = async (
  client: Connection,
  where: string,
  options?: { readonly pollMs?: number; readonly timeoutMs?: number },
): Promise<string | undefined> => {
  const pollMs = options?.pollMs ?? 100;
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const stuck = await inactiveUndoTablespaces(client);
    if (stuck.length === 0) {
      return undefined;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return `${where}: undo tablespace truncation did not finish within ${timeoutMs} ms; still inactive: ${stuck.join(", ")}`;
    }
    await sleep(Math.min(pollMs, remaining));
  }
};

/**
 * Runs an item's setupStatements or cleanupStatements one by one, with the undo-truncation
 * barrier after each statement — and once before an array cleanup, whose probe may have
 * inactivated a tablespace itself. Query errors propagate to the caller; a barrier timeout is
 * returned as a problem. String setup/cleanup never comes here and runs exactly as before.
 */
const runStatementsWithUndoBarrier = async (
  client: Connection,
  statements: readonly string[],
  where: string,
  beforeCleanup: boolean,
): Promise<string | undefined> => {
  if (beforeCleanup) {
    const problem = await waitForUndoTruncation(client, where);
    if (problem !== undefined) {
      return problem;
    }
  }
  for (const sql of statements) {
    await client.query(sql);
    const problem = await waitForUndoTruncation(client, where);
    if (problem !== undefined) {
      return problem;
    }
  }
  return undefined;
};

const showDatabases = async (client: Connection): Promise<Set<string>> => {
  const [rows] = await client.query<RowDataPacket[]>(
    "SELECT SCHEMA_NAME AS name FROM INFORMATION_SCHEMA.SCHEMATA",
  );
  return new Set(rows.map((row) => String(row["name"])));
};

const dropNewDatabases = async (admin: Connection, baseline: ReadonlySet<string>) => {
  const current = await showDatabases(admin);
  for (const name of current) {
    if (!baseline.has(name)) {
      await admin.query(`DROP DATABASE IF EXISTS ${quoteName(name)}`);
    }
  }
};

const settingsProblem = async (admin: Connection): Promise<string | undefined> => {
  const [rows] = await admin.query<RowDataPacket[]>(
    `SELECT VERSION() AS version, @@GLOBAL.sql_mode AS globalSqlMode,
      @@SESSION.sql_mode AS sessionSqlMode, @@character_set_server AS characterSetServer,
      @@collation_server AS collationServer,
      @@default_collation_for_utf8mb4 AS defaultCollationForUtf8mb4,
      @@default_storage_engine AS defaultStorageEngine`,
  );
  const row = rows[0];
  const actual = {
    characterSetServer: row?.["characterSetServer"],
    collationServer: row?.["collationServer"],
    defaultCollationForUtf8mb4: row?.["defaultCollationForUtf8mb4"],
    defaultStorageEngine: row?.["defaultStorageEngine"],
    globalSqlMode: row?.["globalSqlMode"],
    sessionSqlMode: row?.["sessionSqlMode"],
    version: row?.["version"],
  };
  const expected = {
    characterSetServer: "utf8mb4",
    collationServer: "utf8mb4_0900_ai_ci",
    defaultCollationForUtf8mb4: "utf8mb4_0900_ai_ci",
    defaultStorageEngine: "InnoDB",
    globalSqlMode: defaultSqlMode,
    sessionSqlMode: defaultSqlMode,
    version: serverVersion,
  };
  return JSON.stringify(actual) === JSON.stringify(expected)
    ? undefined
    : `unexpected MySQL settings: ${JSON.stringify(actual)}`;
};

const statementsOf = (item: Item) => [
  ...item.probes.map((sql) => ({ rejection: false, sql })),
  ...(item.rejects ?? []).map((sql) => ({ rejection: true, sql })),
];

interface ProbeContext {
  readonly infileStreamFactory?: InfileStreamFactory;
  readonly render: (sql: string) => string;
  readonly verifyOutputs?: () => Promise<string | undefined>;
}

const identityProbeContext: ProbeContext = { render: (sql) => sql };

const escapeSqlString = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");

/** Render only the explicit native-path tokens; all other SQL text stays byte-identical. */
export const renderNativeSql = (
  sql: string,
  replacements: Readonly<Record<string, string>>,
): string =>
  Object.entries(replacements).reduce(
    (rendered, [token, path]) => rendered.replaceAll(token, escapeSqlString(path)),
    sql,
  );

/** The path of `name` inside `directory`, or the failure when it escapes it. */
const nativePath = (directory: string, name: string): string | Error => {
  const target = resolve(directory, name);
  const fromDirectory = relative(directory, target);
  if (
    fromDirectory.length === 0 ||
    fromDirectory === ".." ||
    fromDirectory.startsWith(`..${sep}`) ||
    isAbsolute(fromDirectory)
  ) {
    return new Error(`native file path escapes its workspace: ${JSON.stringify(name)}`);
  }
  return target;
};

const itemHasToken = (item: Item, token: string): boolean =>
  [
    ...statementsOf(item).map(({ sql }) => sql),
    ...(item.setup === undefined ? [] : [item.setup]),
    ...(item.setupStatements ?? []),
    ...(item.cleanup === undefined ? [] : [item.cleanup]),
    ...(item.cleanupStatements ?? []),
  ].some((sql) => sql.includes(token));

const itemNeedsWorkspace = (item: Item): boolean =>
  item.nativeFiles !== undefined || itemHasToken(item, "{{secureFilePriv}}");

/**
 * Whether one statement needs a disposable second session: the token sits in the statement itself
 * or in the item's setup/cleanup texts, which run for every statement. Setup is the intended place
 * — it is never parsed, so the token never reaches the analyzer.
 */
const statementNeedsSecondConnection = (item: Item, sql: string): boolean =>
  sql.includes("{{secondConnectionId}}") ||
  [
    item.setup,
    item.cleanup,
    ...(item.setupStatements ?? []),
    ...(item.cleanupStatements ?? []),
  ].some((text) => text !== undefined && text.includes("{{secondConnectionId}}"));

interface PreparedProbe {
  readonly context: ProbeContext;
  readonly directory?: string;
  readonly dispose: () => Promise<void>;
}

/**
 * Creates the fresh per-statement file workspace and its restricted LOCAL INFILE stream, or returns
 * the failure after removing the workspace.
 */
export const prepareProbe = async (
  secure: string,
  item: Item,
  replacements: Readonly<Record<string, string>> = {},
): Promise<PreparedProbe | Error> => {
  if (!itemNeedsWorkspace(item)) {
    return {
      context: { render: (sql) => renderNativeSql(sql, replacements) },
      dispose: async () => {},
    };
  }
  const directory = await mkdtemp(join(secure, "probe-"));
  const abandon = async (failure: Error): Promise<Error> => {
    await rm(directory, { force: true, recursive: true });
    return failure;
  };
  try {
    const declared = new Map<string, string>();
    const paths = { input: new Map<string, string>(), output: new Map<string, string>() };
    for (const [kind, names] of [
      ["input", Object.keys(item.nativeFiles?.inputs ?? {})],
      ["output", item.nativeFiles?.outputs ?? []],
    ] as const) {
      for (const name of names) {
        const path = nativePath(directory, name);
        if (path instanceof Error) {
          return await abandon(path);
        }
        paths[kind].set(name, path);
        const key = nativeFileIdentity(name);
        const other = declared.get(key);
        if (other !== undefined) {
          return await abandon(
            new Error(
              `native ${kind} path ${JSON.stringify(name)} duplicates ${other} after case/Unicode normalization`,
            ),
          );
        }
        declared.set(key, `${kind} ${JSON.stringify(name)}`);
      }
    }
    const allReplacements = { ...replacements, "{{secureFilePriv}}": directory };
    const inputs = item.nativeFiles?.inputs ?? {};
    const allowedInputs = new Map<string, string>();
    for (const [name, path] of paths.input) {
      const content = inputs[name]!;
      await writeFile(path, content, "utf8");
      allowedInputs.set(path, content);
    }
    const outputs = [...paths.output];
    return {
      context: {
        render: (sql) => renderNativeSql(sql, allReplacements),
        ...(allowedInputs.size === 0
          ? {}
          : {
              infileStreamFactory: (path: string): Readable => {
                const content = allowedInputs.get(path);
                return content === undefined
                  ? new Readable({
                      read() {
                        this.destroy(new Error(`undeclared LOCAL INFILE path: ${path}`));
                      },
                    })
                  : Readable.from([Buffer.from(content)]);
              },
            }),
        ...(outputs.length === 0
          ? {}
          : {
              verifyOutputs: async (): Promise<string | undefined> => {
                for (const [name, path] of outputs) {
                  try {
                    const info = await stat(path);
                    if (!info.isFile() || info.size === 0) {
                      return `native output ${JSON.stringify(name)} is not a non-empty file`;
                    }
                  } catch (error) {
                    return `native output ${JSON.stringify(name)}: ${message(error)}`;
                  }
                }
                return undefined;
              },
            }),
      },
      directory,
      dispose: async () => rm(directory, { force: true, recursive: true }),
    };
  } catch (error) {
    return await abandon(asError(error));
  }
};

/** The disposable target session of a {{secondConnectionId}} statement. */
interface SecondConnection {
  readonly dispose: () => Promise<void>;
  /** The target's own numeric CONNECTION_ID(), never the admin or probe connection's. */
  readonly id: number;
}

/**
 * Opens the disposable target session of a {{secondConnectionId}} statement: a connection on the
 * same cluster and database as the probe, whose numeric CONNECTION_ID() the setup can stash in a
 * user variable, running SELECT SLEEP(60) so a KILL probe has a live query to kill. The admin
 * connection polls INFORMATION_SCHEMA.PROCESSLIST until the target's query is visible, so the
 * probe never races the SLEEP's start. The returned dispose destroys the target — never the admin
 * or probe connection — and awaits the target query's caught promise; the statement loops call it
 * in finally, on success and every error path. A startup failure destroys the target here before
 * it is returned, so the loops never hold a half-open session.
 */
const startSecondConnection = async (
  admin: Connection,
  cluster: MysqlCluster,
  where: string,
): Promise<SecondConnection | Error> => {
  let target: Connection | undefined;
  let query: Promise<unknown> | undefined;
  const abandon = async (failure: Error): Promise<Error> => {
    target?.destroy();
    await query;
    return failure;
  };
  try {
    // cov_db is dropped between statements, so create it for the target handshake; runProbe drops
    // and recreates it before the probe, which the sleeping target survives (SLEEP holds no locks).
    await admin.query(`CREATE DATABASE IF NOT EXISTS ${quoteName(database)}`);
    const connected = await connectionOrError(cluster, database);
    if (connected instanceof Error) {
      return await abandon(connected);
    }
    target = connected;
    const [rows] = await target.query<RowDataPacket[]>("SELECT CONNECTION_ID() AS id");
    const id = Number(rows[0]?.["id"]);
    if (!Number.isInteger(id)) {
      return await abandon(
        new Error(`${where}: second connection returned no numeric CONNECTION_ID()`),
      );
    }
    // Start the SLEEP without awaiting it; the caught promise is awaited in dispose.
    query = target.query("SELECT SLEEP(60)").catch(() => undefined);
    const deadline = performance.now() + 10_000;
    for (;;) {
      const [processlist] = await admin.query<RowDataPacket[]>(
        `SELECT INFO FROM INFORMATION_SCHEMA.PROCESSLIST WHERE ID = ${id}`,
      );
      const info = processlist[0]?.["INFO"];
      if (typeof info === "string" && info.includes("SLEEP(60)")) {
        const session = target;
        const running = query;
        return {
          dispose: async () => {
            session.destroy();
            await running;
          },
          id,
        };
      }
      if (performance.now() >= deadline) {
        return await abandon(
          new Error(`${where}: second connection ${id} did not appear in PROCESSLIST within 10 s`),
        );
      }
      await sleep(50);
    }
  } catch (error) {
    return await abandon(asError(error));
  }
};

/** A clone destination is a fresh sibling of data/, inside the disposable server directory. */
export const cloneDirectoryFor = async (cluster: MysqlCluster): Promise<string | Error> => {
  const directory = join(cluster.directory, "clone");
  const isWithin = (from: string): boolean =>
    from.length === 0 || (from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from));
  const fromDatadir = relative(cluster.datadir, directory);
  const fromOwnDirectory = relative(cluster.directory, directory);
  if (isWithin(fromDatadir) || fromOwnDirectory.length === 0 || !isWithin(fromOwnDirectory)) {
    return new Error(
      `clone destination must be outside the source datadir and inside the disposable server directory: ${directory}`,
    );
  }
  try {
    await stat(directory);
  } catch (error) {
    return (error as { readonly code?: unknown } | null)?.code === "ENOENT"
      ? directory
      : asError(error);
  }
  return new Error(`clone destination already exists: ${directory}`);
};

const verifyClone = async (admin: Connection, directory: string): Promise<string | undefined> => {
  try {
    const [rows] = await admin.query<RowDataPacket[]>(
      "SELECT STATE FROM performance_schema.clone_status",
    );
    if (rows.length === 0) {
      return "performance_schema.clone_status is empty after CLONE LOCAL DATA DIRECTORY";
    }
    const incomplete = rows.filter((row) => String(row["STATE"]) !== "Completed");
    if (incomplete.length > 0) {
      return `clone status is not Completed: ${JSON.stringify(rows)}`;
    }
    const entries = await readdir(directory);
    const missing = ["#clone", "mysql.ibd", "undo_001"].filter((entry) => !entries.includes(entry));
    return missing.length === 0
      ? undefined
      : `clone directory ${directory} is missing ${missing.join(", ")}`;
  } catch (error) {
    return `clone verification failed for ${directory}: ${message(error)}`;
  }
};

interface ProbeResult {
  /** A probe error deferred while we determine whether an ownServer exit was expected. */
  readonly error?: unknown;
  readonly failures: string[];
}

/** Runs setup and one probe/rejection probe on a new session. Cleanup is the caller's responsibility. */
const runProbe = async (
  admin: Connection,
  cluster: MysqlCluster,
  section: string,
  item: Item,
  sql: string,
  rejection: boolean,
  deferProbeError: boolean,
  context: ProbeContext = identityProbeContext,
): Promise<ProbeResult> => {
  const where = `${section} / ${item.form}`;
  const renderedSql = context.render(sql);
  const failures: string[] = [];
  let deferred: unknown;
  let step = "setup";
  let client: Connection | undefined;
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${quoteName(database)}`);
    await admin.query(`CREATE DATABASE ${quoteName(database)}`);
    const connected = await connectionOrError(cluster, database, context.infileStreamFactory);
    if (connected instanceof Error) {
      failures.push(`${where}: setup: ${connected.message} in ${renderedSql.trim()}`);
      return { failures };
    }
    client = connected;
    if (item.setupStatements !== undefined) {
      const problem = await runStatementsWithUndoBarrier(
        client,
        item.setupStatements.map(context.render),
        where,
        false,
      );
      if (problem !== undefined) {
        failures.push(problem);
        return { failures };
      }
    } else if (item.setup !== undefined) {
      await client.query(context.render(item.setup));
    }
    // DO 0 returns an OK packet without changing the transaction. On the pinned server its
    // serverStatus has bit 0 set after START TRANSACTION, BEGIN and XA START, and clear otherwise.
    const [header] = await client.query<ResultSetHeader>("DO 0");
    const problem = transactionProblem(item.oneDocument === true, header.serverStatus);
    if (problem !== undefined) {
      failures.push(`${where}: ${problem} in ${renderedSql.trim()}`);
    } else {
      step = "probe";
      await client.query(renderedSql);
      if (!rejection && context.verifyOutputs !== undefined) {
        const outputProblem = await context.verifyOutputs();
        if (outputProblem !== undefined) {
          failures.push(`${where}: ${outputProblem}`);
        }
      }
      if (rejection) {
        failures.push(`${where}: the engine accepts the rejection probe in ${renderedSql.trim()}`);
      }
    }
  } catch (error) {
    if (deferProbeError && step === "probe") {
      deferred = error;
    } else if (step !== "probe" || !rejection || !isExpectedRejection(error)) {
      failures.push(`${where}: ${step}: ${message(error)} in ${renderedSql.trim()}`);
    }
  } finally {
    if (deferProbeError) {
      client?.destroy();
    } else {
      await closeClient(client);
    }
  }
  return { ...(deferred === undefined ? {} : { error: deferred }), failures };
};

/** Drops probe databases, runs cleanup on admin, then resets its session. */
const finishProbe = async (
  admin: Connection,
  baseline: ReadonlySet<string>,
  section: string,
  item: Item,
  context: ProbeContext = identityProbeContext,
): Promise<string[]> => {
  const where = `${section} / ${item.form}`;
  const failures: string[] = [];
  try {
    await dropNewDatabases(admin, baseline);
  } catch (error) {
    failures.push(`${where}: database cleanup: ${message(error)}`);
  }
  if (item.cleanupStatements !== undefined) {
    try {
      const problem = await runStatementsWithUndoBarrier(
        admin,
        item.cleanupStatements.map(context.render),
        where,
        true,
      );
      if (problem !== undefined) {
        failures.push(problem);
      }
    } catch (error) {
      failures.push(`${where}: cleanup: ${message(error)}`);
    }
  } else if (item.cleanup !== undefined) {
    try {
      await admin.query(context.render(item.cleanup));
    } catch (error) {
      failures.push(`${where}: cleanup: ${message(error)}`);
    }
  }
  try {
    await dropNewDatabases(admin, baseline);
    await admin.reset();
  } catch (error) {
    failures.push(`${where}: cleanup: ${message(error)}`);
  }
  return failures;
};

const disconnectCodes: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "PROTOCOL_CONNECTION_LOST",
  "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR",
  "PROTOCOL_ENQUEUE_AFTER_QUIT",
]);
const disconnectErrnos: ReadonlySet<number> = new Set([2002, 2003, 2006, 2013, 2055]);

const isDisconnectError = (error: unknown): boolean => {
  const code = (error as { readonly code?: unknown } | null)?.code;
  const errno = (error as { readonly errno?: unknown } | null)?.errno;
  return (
    (typeof code === "string" && disconnectCodes.has(code)) ||
    (typeof errno === "number" && disconnectErrnos.has(errno)) ||
    (error instanceof Error && /lost connection|gone away/i.test(error.message))
  );
};

/** A refusal returned by mysqld, as opposed to a driver, protocol or transport failure. */
const isServerSqlError = (error: unknown): boolean => {
  const candidate = error as {
    readonly code?: unknown;
    readonly errno?: unknown;
    readonly sqlMessage?: unknown;
    readonly sqlState?: unknown;
  } | null;
  if (typeof candidate?.errno !== "number" || typeof candidate.sqlState !== "string") {
    return false;
  }
  if (candidate.code === undefined) {
    // mysql2 leaves code undefined for refusals it does not map yet (errno 6006, sqlState
    // '0A000': "EXPLAIN INTO does not support implicit FORMAT", the 2026-12-19 native EXPLAIN/replication experiment); the
    // numeric errno, sqlState and sqlMessage still name a refusal returned by mysqld. Driver
    // and transport errors carry no server sqlState/sqlMessage, so they stay excluded; a
    // disconnect errno never names a refusal, even if a driver error carried those fields.
    return typeof candidate.sqlMessage === "string" && !disconnectErrnos.has(candidate.errno);
  }
  return typeof candidate.code === "string" && candidate.code.startsWith("ER_");
};

const interruptedServerCodes: ReadonlySet<string> = new Set([
  "ER_CONNECTION_KILLED",
  "ER_QUERY_INTERRUPTED",
  "ER_SERVER_GONE_ERROR",
  "ER_SERVER_LOST",
]);

/**
 * The same interruptions by numeric errno, for refusals whose code mysql2 leaves unmapped:
 * ER_QUERY_INTERRUPTED (1317), ER_CONNECTION_KILLED (1927) and ER_SESSION_WAS_KILLED (3169).
 * ER_SERVER_GONE_ERROR (2006) and ER_SERVER_LOST (2013) are disconnect errnos, which
 * isServerSqlError already excludes from its code-absent fallback.
 */
const interruptedServerErrnos: ReadonlySet<number> = new Set([1317, 1927, 3169]);

/** A normal refusal is valid for a rejection; an interrupted or killed session is not. */
export const isExpectedRejection = (error: unknown): boolean => {
  if (!isServerSqlError(error)) {
    return false;
  }
  const candidate = error as {
    readonly code?: unknown;
    readonly errno?: unknown;
    readonly sqlState?: unknown;
  };
  return (
    (typeof candidate.code !== "string" || !interruptedServerCodes.has(candidate.code)) &&
    (typeof candidate.errno !== "number" || !interruptedServerErrnos.has(candidate.errno)) &&
    candidate.sqlState !== "70100"
  );
};

interface OwnProbeOutcome {
  readonly error?: unknown;
  readonly exitCode?: number | null;
  readonly expectedRestart?: boolean;
  readonly live: boolean;
  readonly probeFailed?: boolean;
  readonly processError?: unknown;
  readonly rejection: boolean;
  readonly sql: string;
  readonly timedOut: boolean;
  readonly where: string;
}

/** Failures of an ownServer probe after its server is found live, stopped or unresponsive. */
export const ownProbeProblems = ({
  error,
  exitCode,
  expectedRestart,
  live,
  probeFailed,
  processError,
  rejection,
  sql,
  timedOut,
  where,
}: OwnProbeOutcome): readonly string[] => {
  const problems: string[] = [];
  const disconnect = error !== undefined && isDisconnectError(error);
  const probeError = () => `${where}: probe: ${message(error)} in ${sql.trim()}`;
  if (processError !== undefined) {
    problems.push(`${where}: own server process error: ${message(processError)}`);
  }
  if (live) {
    if (!rejection && /^\s*SHUTDOWN\b/i.test(sql)) {
      problems.push(`${where}: own server is still live after SHUTDOWN in ${sql.trim()}`);
    }
    const expectedRestartDisconnect = expectedRestart === true && !rejection && disconnect;
    if (
      error !== undefined &&
      !expectedRestartDisconnect &&
      (!rejection || !isExpectedRejection(error))
    ) {
      problems.push(probeError());
    }
    return problems;
  }
  if (exitCode === 0) {
    if (rejection) {
      if (error !== undefined) {
        problems.push(
          `${where}: rejection probe may have executed before the clean exit: ${message(error)} in ${sql.trim()}`,
        );
      } else if (probeFailed !== true) {
        problems.push(
          `${where}: rejection probe did not refuse before the clean exit in ${sql.trim()}`,
        );
      }
    } else if (!/^\s*SHUTDOWN\b/i.test(sql)) {
      problems.push(`${where}: own server exited with code 0 in ${sql.trim()}`);
      if (error !== undefined) {
        problems.push(probeError());
      }
    } else if (error !== undefined && !disconnect) {
      problems.push(probeError());
    }
    return problems;
  }
  if (error !== undefined && (!rejection || !isExpectedRejection(error))) {
    problems.push(probeError());
  }
  if (processError === undefined || exitCode !== undefined) {
    problems.push(
      `${where}: own server ${timedOut ? "did not exit" : `exited with code ${String(exitCode)}`}`,
    );
  }
  return problems;
};

interface OwnReadiness {
  readonly admin?: Connection;
  readonly exitCode?: number | null;
  readonly processError?: unknown;
  readonly timedOut: boolean;
}

/**
 * A live admin connection, or the definitive process exit. When `restartAfter` is set, the old
 * process is not accepted: RESTART must have exited 16 and its replacement must accept DO 0.
 * When `expectExit` is set, a live old process is not accepted either: SHUTDOWN must have exited.
 * Only when neither restart nor exit is expected may `reuse` — the probe's own admin session —
 * answer first: a current-account password change leaves existing sessions authenticated, so a
 * fresh root connection would be refused while the old session is still lively. RESTART and
 * SHUTDOWN never reuse it, because the old session dies with the process.
 */
const ownReadiness = async (
  cluster: MysqlCluster,
  restartAfter?: number,
  expectExit = false,
  reuse?: Connection,
): Promise<OwnReadiness> => {
  if (reuse !== undefined && restartAfter === undefined && !expectExit) {
    try {
      const ready = await within(reuse.query("DO 0"), 1_000, () => {});
      if (ready !== timeoutMarker) {
        return { admin: reuse, timedOut: false };
      }
    } catch {
      // The old session is gone; fall through to a fresh connection or the exit race.
    }
  }
  const exited: Promise<OwnReadiness> = cluster.waitForExit().then(
    (exitCode) => ({ exitCode, timedOut: false }),
    (processError: unknown) => ({ processError, timedOut: false }),
  );
  const deadline = performance.now() + 30_000;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      return { timedOut: true };
    }
    if (!expectExit && (restartAfter === undefined || cluster.restartCount() > restartAfter)) {
      const attempt = Math.min(1_000, remaining);
      const admin: Connection | typeof timeoutMarker = await connectClient(
        cluster,
        undefined,
        attempt,
      ).catch((): typeof timeoutMarker => timeoutMarker);
      if (admin !== timeoutMarker) {
        try {
          const ready = await within(admin.query("DO 0"), attempt, () => admin.destroy());
          if (ready !== timeoutMarker) {
            return { admin, timedOut: false };
          }
        } catch {
          // The exit race below reports a stopped server; otherwise retry until the deadline.
        }
        admin.destroy();
      }
    }
    const outcome = await Promise.race([exited, sleep(200).then(() => undefined)]);
    if (outcome !== undefined) {
      return outcome;
    }
  }
};

/**
 * Checks `catalog` on embedded MySQL only. External and disabled configurations exit 1 before any
 * download or connection, because these probes deliberately change server-wide state.
 */
export const embeddedCheck = async (
  catalog: Catalog,
  progress: (done: number, total: number) => void,
): Promise<NativeCheck> => {
  if (catalog.dialect !== "mysql") {
    process.stderr.write(`mysql-native expects a MySQL catalog, got ${catalog.dialect}\n`);
    process.exit(1);
  }
  const config = resolveServerConfig(process.env);
  if (config.kind !== "embedded") {
    process.stderr.write(
      `the MySQL probes run only on the embedded server: ${config.kind === "off" ? config.reason : "unset UNCUTSQL_MYSQL_URL"}\n`,
    );
    process.exit(1);
  }

  const work = await mkdtemp(join(tmpdir(), "uncutsql-mysql-coverage-"));
  let template: MysqlCluster | undefined;
  let cluster: MysqlCluster | undefined;
  let admin: Connection | undefined;
  const failures: string[] = [];
  const pendingOwnCleanup: MysqlCluster[] = [];
  const stopMain = async () => {
    const currentAdmin = admin;
    const currentCluster = cluster;
    await closeClient(currentAdmin);
    await currentCluster?.stop();
    admin = undefined;
    cluster = undefined;
  };

  try {
    const secure = join(work, "secure");
    await mkdir(secure);
    const args = ["--local-infile=1", `--secure-file-priv=${secure}`];
    template = await startEmbedded({ args });
    const runningTemplate = template;
    const spare = await addSpareRoom(runningTemplate);
    if (spare !== undefined) {
      failures.push(spare);
      return { failures, server: pinnedVersion };
    }
    try {
      await runningTemplate.stop({ remove: false });
    } catch (error) {
      failures.push(`template shutdown: ${message(error)}`);
      return { failures, server: pinnedVersion };
    }
    cluster = await startEmbedded({ args, copyDatadir: runningTemplate.datadir });
    const connected = await connectionOrError(cluster);
    if (connected instanceof Error) {
      failures.push(connected.message);
      return { failures, server: pinnedVersion };
    }
    admin = connected;
    const settings = await settingsProblem(admin);
    if (settings !== undefined) {
      failures.push(settings);
      return { failures, server: pinnedVersion };
    }
    const room = await spareRoomProblem(admin);
    if (room !== undefined) {
      failures.push(room);
      return { failures, server: pinnedVersion };
    }
    const baselineDatabases = await showDatabases(admin);
    if (baselineDatabases.has(database)) {
      failures.push(`${database} already exists on the embedded server`);
      return { failures, server: pinnedVersion };
    }
    const baselineState: ServerSnapshot = await snapshotServer(admin, cluster.directory);
    const items = catalog.sections.flatMap((section) =>
      section.items.map((item) => ({ item, section: section.title })),
    );
    const ordinary = items.filter(({ item }) => item.ownServer === undefined);
    const ownServer = items.filter(({ item }) => item.ownServer !== undefined);
    let done = 0;

    for (const { item, section } of ordinary) {
      progress(++done, items.length);
      if (item.skipNative !== undefined) {
        continue;
      }
      for (const { rejection, sql } of statementsOf(item)) {
        let prepared: PreparedProbe | undefined;
        let second: SecondConnection | undefined;
        try {
          const replacements: Record<string, string> = {};
          if (statementNeedsSecondConnection(item, sql)) {
            const opened = await startSecondConnection(admin, cluster, `${section} / ${item.form}`);
            if (opened instanceof Error) {
              failures.push(`${section} / ${item.form}: second connection: ${opened.message}`);
              continue;
            }
            second = opened;
            replacements["{{secondConnectionId}}"] = String(second.id);
          }
          const workspace = await prepareProbe(secure, item, replacements);
          if (workspace instanceof Error) {
            failures.push(`${section} / ${item.form}: probe workspace: ${workspace.message}`);
            continue;
          }
          prepared = workspace;
          try {
            const result = await runProbe(
              admin,
              cluster,
              section,
              item,
              sql,
              rejection,
              false,
              prepared.context,
            );
            failures.push(...result.failures);
          } catch (error) {
            failures.push(`${section} / ${item.form}: probe execution: ${message(error)}`);
          }
          try {
            failures.push(
              ...(await finishProbe(admin, baselineDatabases, section, item, prepared.context)),
            );
          } catch (error) {
            failures.push(`${section} / ${item.form}: probe cleanup: ${message(error)}`);
          }
        } catch (error) {
          failures.push(`${section} / ${item.form}: probe workspace: ${message(error)}`);
        } finally {
          try {
            await prepared?.dispose();
          } catch (error) {
            failures.push(`${section} / ${item.form}: workspace cleanup: ${message(error)}`);
          }
          if (second !== undefined) {
            try {
              await second.dispose();
            } catch (error) {
              failures.push(
                `${section} / ${item.form}: second connection cleanup: ${message(error)}`,
              );
            }
          }
        }
      }
      const differences = stateDifferences(
        baselineState,
        await snapshotServer(admin, cluster.directory),
      );
      if (differences.length > 0) {
        failures.push(`${section} / ${item.form}: server state changed: ${differences.join("; ")}`);
        await stopMain();
        cluster = await startEmbedded({ args, copyDatadir: runningTemplate.datadir });
        const restoredConnection = await connectionOrError(cluster);
        if (restoredConnection instanceof Error) {
          failures.push(restoredConnection.message);
          return { failures, server: pinnedVersion };
        }
        admin = restoredConnection;
        const restoredSettings = await settingsProblem(admin);
        if (restoredSettings !== undefined) {
          failures.push(restoredSettings);
          return { failures, server: pinnedVersion };
        }
        const restored = stateDifferences(
          baselineState,
          await snapshotServer(admin, cluster.directory),
        );
        if (restored.length > 0) {
          failures.push(`could not restore the MySQL template: ${restored.join("; ")}`);
          return { failures, server: pinnedVersion };
        }
      }
    }

    await stopMain();
    for (const { item, section } of ownServer) {
      progress(++done, items.length);
      if (item.skipNative !== undefined) {
        continue;
      }
      for (const { rejection, sql } of statementsOf(item)) {
        const own = await startEmbedded({
          args: [...args, ...(item.ownServerArgs ?? [])],
          copyDatadir: runningTemplate.datadir,
          superviseRestart: true,
        });
        let ownAdmin: Connection | undefined;
        let readinessAdmin: Connection | undefined;
        let prepared: PreparedProbe | undefined;
        let second: SecondConnection | undefined;
        let cloneDirectory: string | undefined;
        let stopExpectation: "exit" | "live" = "live";
        try {
          const connected = await connectionOrError(own);
          if (connected instanceof Error) {
            failures.push(
              `${section} / ${item.form}: setup: ${connected.message} in ${sql.trim()}`,
            );
            continue;
          }
          ownAdmin = connected;
          const replacements: Record<string, string> = {};
          if (itemHasToken(item, "{{cloneDirectory}}")) {
            const destination = await cloneDirectoryFor(own);
            if (destination instanceof Error) {
              failures.push(`${section} / ${item.form}: own probe: ${destination.message}`);
              continue;
            }
            cloneDirectory = destination;
            replacements["{{cloneDirectory}}"] = cloneDirectory;
          }
          if (itemHasToken(item, "{{probeDataDirectory}}")) {
            // The probe database directory inside this disposable datadir; runProbe creates cov_db
            // before setup, so staging SQL can write MYD/MYI files there. The token alone needs no
            // file workspace: prepareProbe renders replacements without one.
            replacements["{{probeDataDirectory}}"] = join(own.datadir, database);
          }
          if (statementNeedsSecondConnection(item, sql)) {
            const opened = await startSecondConnection(ownAdmin, own, `${section} / ${item.form}`);
            if (opened instanceof Error) {
              failures.push(`${section} / ${item.form}: second connection: ${opened.message}`);
              continue;
            }
            second = opened;
            replacements["{{secondConnectionId}}"] = String(second.id);
          }
          const workspace = await prepareProbe(secure, item, replacements);
          if (workspace instanceof Error) {
            failures.push(`${section} / ${item.form}: own probe: ${workspace.message}`);
            continue;
          }
          prepared = workspace;
          const restartsBefore = own.restartCount();
          let result: ProbeResult | undefined;
          try {
            result = await runProbe(
              ownAdmin,
              own,
              section,
              item,
              sql,
              rejection,
              true,
              prepared.context,
            );
            failures.push(...result.failures);
          } catch (error) {
            failures.push(`${section} / ${item.form}: probe execution: ${message(error)}`);
          }
          if (result !== undefined) {
            const expectedRestart =
              /^\s*RESTART\b/i.test(sql) &&
              (result.error === undefined || isDisconnectError(result.error));
            const expectedShutdown =
              /^\s*SHUTDOWN\b/i.test(sql) &&
              (result.error === undefined || isDisconnectError(result.error));
            stopExpectation = expectedShutdown ? "exit" : "live";
            const readiness = await ownReadiness(
              own,
              expectedRestart ? restartsBefore : undefined,
              expectedShutdown,
              ownAdmin,
            );
            readinessAdmin = readiness.admin;
            if (
              cloneDirectory !== undefined &&
              !rejection &&
              result.error === undefined &&
              result.failures.length === 0
            ) {
              const cloneProblem =
                readiness.admin === undefined
                  ? `clone verification cannot run after the server stopped: ${cloneDirectory}`
                  : await verifyClone(readiness.admin, cloneDirectory);
              if (cloneProblem !== undefined) {
                failures.push(`${section} / ${item.form}: ${cloneProblem}`);
              }
            }
            if (readiness.admin !== undefined) {
              failures.push(
                ...(await finishProbe(
                  readiness.admin,
                  baselineDatabases,
                  section,
                  item,
                  prepared?.context,
                )),
              );
            } else if (item.cleanup !== undefined || item.cleanupStatements !== undefined) {
              failures.push(
                `${section} / ${item.form}: cleanup cannot run after the server stopped`,
              );
            }
            // readinessAdmin may be the reused ownAdmin; destroy each distinct connection once.
            const readinessToClose = readinessAdmin;
            readinessAdmin = undefined;
            if (readinessToClose !== undefined && readinessToClose !== ownAdmin) {
              readinessToClose.destroy();
            }
            const ownToClose = ownAdmin;
            ownAdmin = undefined;
            ownToClose?.destroy();
            failures.push(
              ...ownProbeProblems({
                error: result.error,
                ...(expectedRestart ? { expectedRestart: true } : {}),
                ...(readiness.exitCode === undefined ? {} : { exitCode: readiness.exitCode }),
                live: readiness.admin !== undefined,
                probeFailed: result.failures.length > 0,
                ...(readiness.processError === undefined
                  ? {}
                  : { processError: readiness.processError }),
                rejection,
                sql,
                timedOut: readiness.timedOut,
                where: `${section} / ${item.form}`,
              }),
            );
          } else if (prepared !== undefined && ownAdmin !== undefined) {
            try {
              failures.push(
                ...(await finishProbe(
                  ownAdmin,
                  baselineDatabases,
                  section,
                  item,
                  prepared.context,
                )),
              );
            } catch (error) {
              failures.push(`${section} / ${item.form}: probe cleanup: ${message(error)}`);
            }
          }
        } catch (error) {
          failures.push(`${section} / ${item.form}: own probe: ${message(error)}`);
        } finally {
          // readinessAdmin may be the reused ownAdmin; destroy each distinct connection once.
          if (readinessAdmin !== undefined && readinessAdmin !== ownAdmin) {
            readinessAdmin.destroy();
          }
          ownAdmin?.destroy();
          try {
            await prepared?.dispose();
          } catch (error) {
            failures.push(`${section} / ${item.form}: workspace cleanup: ${message(error)}`);
          }
          if (second !== undefined) {
            try {
              await second.dispose();
            } catch (error) {
              failures.push(
                `${section} / ${item.form}: second connection cleanup: ${message(error)}`,
              );
            }
          }
          try {
            await own.stop({ expect: stopExpectation });
          } catch (error) {
            failures.push(`${section} / ${item.form}: own server cleanup: ${message(error)}`);
            pendingOwnCleanup.push(own);
          }
        }
      }
    }
    return { failures, server: pinnedVersion };
  } finally {
    try {
      await stopMain();
    } catch (error) {
      failures.push(`cleanup: ${message(error)}`);
    }
    try {
      await template?.stop();
    } catch (error) {
      failures.push(`template cleanup: ${message(error)}`);
    }
    for (const own of pendingOwnCleanup) {
      try {
        await own.stop();
      } catch (error) {
        failures.push(`own server cleanup retry: ${message(error)}`);
      }
    }
    try {
      await rm(work, { force: true, recursive: true });
    } catch (error) {
      failures.push(`work cleanup: ${message(error)}`);
    }
  }
};
