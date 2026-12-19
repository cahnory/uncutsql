// Native check of the MySQL catalog on a throwaway embedded 8.4.13.1 server. Every probe gets a
// fresh cov_db and session. Server-wide state is swept after each item and restored from a stopped
// template after a leak. ownServer probes run later, each on a disposable copy of that template.
// The report's dynamic loaders intentionally share this export name with postgresql-native.ts.
// fallow-ignore-file duplicate-export
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import mysql2 from "mysql2/promise";
import type { Connection, ResultSetHeader, RowDataPacket } from "mysql2/promise";

import {
  pinnedVersion,
  quoteName,
  resolveServerConfig,
  serverVersion,
  startEmbedded,
} from "@uncutsql/mysql/native-testing";
import type { MysqlCluster } from "@uncutsql/mysql/native-testing";

import type { Catalog, Item } from "./catalog.ts";
import { snapshotServer, stateDifferences } from "./mysql-state.ts";
import type { ServerSnapshot } from "./mysql-state.ts";

const database = "cov_db";
const defaultSqlMode =
  "ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";
const SERVER_STATUS_IN_TRANS = 0x0001;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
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

const connectClient = (
  cluster: MysqlCluster,
  database?: string,
  milliseconds = 30_000,
): Promise<Connection | typeof timeoutMarker> => {
  const pending = mysql2.createConnection(cluster.connection(database));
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
): Promise<Connection | Error> => {
  try {
    const client = await connectClient(cluster, database);
    return client === timeoutMarker
      ? new Error(`MySQL connection timed out after 30 s on ${cluster.socket}`)
      : client;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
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
    ? "the setup leaves a transaction open but openTransaction is not set"
    : "openTransaction is set but the setup leaves no transaction open";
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
): Promise<ProbeResult> => {
  const where = `${section} / ${item.form}`;
  const failures: string[] = [];
  let deferred: unknown;
  let step = "setup";
  let client: Connection | undefined;
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${quoteName(database)}`);
    await admin.query(`CREATE DATABASE ${quoteName(database)}`);
    const connected = await connectionOrError(cluster, database);
    if (connected instanceof Error) {
      failures.push(`${where}: setup: ${connected.message} in ${sql.trim()}`);
      return { failures };
    }
    client = connected;
    if (item.setup !== undefined) {
      await client.query(item.setup);
    }
    // DO 0 returns an OK packet without changing the transaction. On the pinned server its
    // serverStatus has bit 0 set after START TRANSACTION, BEGIN and XA START, and clear otherwise.
    const [header] = await client.query<ResultSetHeader>("DO 0");
    const problem = transactionProblem(item.openTransaction === true, header.serverStatus);
    if (problem !== undefined) {
      failures.push(`${where}: ${problem} in ${sql.trim()}`);
    } else {
      step = "probe";
      await client.query(sql);
      if (rejection) {
        failures.push(`${where}: the engine accepts the rejection probe in ${sql.trim()}`);
      }
    }
  } catch (error) {
    if (deferProbeError && step === "probe") {
      deferred = error;
    } else if (step !== "probe" || !rejection || !isExpectedRejection(error)) {
      failures.push(`${where}: ${step}: ${message(error)} in ${sql.trim()}`);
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
): Promise<string[]> => {
  const where = `${section} / ${item.form}`;
  const failures: string[] = [];
  try {
    await dropNewDatabases(admin, baseline);
  } catch (error) {
    failures.push(`${where}: database cleanup: ${message(error)}`);
  }
  if (item.cleanup !== undefined) {
    try {
      await admin.query(item.cleanup);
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
    readonly sqlState?: unknown;
  } | null;
  return (
    typeof candidate?.code === "string" &&
    candidate.code.startsWith("ER_") &&
    typeof candidate.errno === "number" &&
    typeof candidate.sqlState === "string"
  );
};

const interruptedServerCodes: ReadonlySet<string> = new Set([
  "ER_CONNECTION_KILLED",
  "ER_QUERY_INTERRUPTED",
  "ER_SERVER_GONE_ERROR",
  "ER_SERVER_LOST",
]);

/** A normal refusal is valid for a rejection; an interrupted or killed session is not. */
const isExpectedRejection = (error: unknown): boolean => {
  if (!isServerSqlError(error)) {
    return false;
  }
  const candidate = error as { readonly code?: unknown; readonly sqlState?: unknown };
  return (
    (typeof candidate.code !== "string" || !interruptedServerCodes.has(candidate.code)) &&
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
 */
const ownReadiness = async (
  cluster: MysqlCluster,
  restartAfter?: number,
  expectExit = false,
): Promise<OwnReadiness> => {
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

const statementsOf = (item: Item) => [
  ...item.probes.map((sql) => ({ rejection: false, sql })),
  ...(item.rejects ?? []).map((sql) => ({ rejection: true, sql })),
];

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
    await runningTemplate.stop({ remove: false });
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
        const result = await runProbe(admin, cluster, section, item, sql, rejection, false);
        failures.push(...result.failures);
        failures.push(...(await finishProbe(admin, baselineDatabases, section, item)));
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
          args,
          copyDatadir: runningTemplate.datadir,
          superviseRestart: true,
        });
        let ownAdmin: Connection | undefined;
        let readinessAdmin: Connection | undefined;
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
          const restartsBefore = own.restartCount();
          const result = await runProbe(ownAdmin, own, section, item, sql, rejection, true);
          failures.push(...result.failures);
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
          );
          readinessAdmin = readiness.admin;
          if (readiness.admin !== undefined) {
            failures.push(
              ...(await finishProbe(readiness.admin, baselineDatabases, section, item)),
            );
          } else if (item.cleanup !== undefined) {
            failures.push(`${section} / ${item.form}: cleanup cannot run after the server stopped`);
          }
          const readinessToClose = readinessAdmin;
          readinessAdmin = undefined;
          readinessToClose?.destroy();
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
        } finally {
          readinessAdmin?.destroy();
          ownAdmin?.destroy();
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
