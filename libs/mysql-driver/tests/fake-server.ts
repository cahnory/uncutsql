// Stand-ins for the driver's connections. The driver opens every connection with mysql2's
// `createConnection`, so a test replaces that function for the length of one run: with a
// statement-recording fake server, or with a wrapper around the real connection.
import { mock } from "node:test";

import mysql from "mysql2/promise";
import type { ConnectionOptions } from "mysql2/promise";

import type { MigrationSource } from "@uncutsql/core";

import { connectionCatalogIdentityQuery, sessionSqlMode } from "../src/connection.ts";
import { mysqlProfile } from "../src/index.ts";
import { databaseList } from "../src/inspect.ts";

export type Row = Readonly<Record<string, unknown>>;

/** The part of a mysql2 connection that the driver uses. */
export interface DriverConnection {
  readonly destroy: () => void;
  readonly end: () => Promise<void>;
  readonly query: (sql: string) => Promise<[readonly Row[]]>;
}

/** Runs `run` with mysql2's `createConnection` replaced by `open`, then restores it. */
export const withConnections = async <A>(
  open: (
    options: ConnectionOptions,
    createConnection: typeof mysql.createConnection,
  ) => Promise<DriverConnection>,
  run: () => Promise<A>,
): Promise<A> => {
  const createConnection = mysql.createConnection;
  const replaced = mock.method(mysql, "createConnection", ((options: ConnectionOptions) =>
    open(options, createConnection)) as unknown as typeof mysql.createConnection);
  try {
    return await run();
  } finally {
    replaced.mock.restore();
  }
};

/**
 * Runs `run` with real driver connections whose every statement goes through `intercept`, which
 * calls `send` for the server's rows.
 */
export const interceptStatements = <A>(
  intercept: (sql: string, send: () => Promise<readonly Row[]>) => Promise<readonly Row[]>,
  run: () => Promise<A>,
): Promise<A> =>
  withConnections(async (options, createConnection) => {
    const connection = await createConnection(options);
    const send = async (sql: string): Promise<readonly Row[]> => {
      const [rows] = await connection.query(sql);
      return Array.isArray(rows) ? (rows as Row[]) : [];
    };
    return {
      destroy: () => connection.destroy(),
      end: () => connection.end(),
      query: async (sql) => [await intercept(sql, () => send(sql))],
    };
  }, run);

// ---------------------------------------------------------------------------
// The statement-recording fake server. Core statements (session, identity, locks, history and
// progress reads and writes, introspection and fingerprint reads) are answered here; anything
// else — the external catalog reads and the migration DDL — defers to the test's `answer`, which
// returns undefined for statements it does not know (then the fake throws).

const historyColumns: readonly (readonly [string, string])[] = [
  ["id", "int"],
  ["sha256", "char(64)"],
  ["dialect", "varchar(64)"],
  ["format_version", "int"],
  ["database_json", "longtext"],
  ["catalog_json", "longtext"],
  ["server_version", "varchar(64)"],
  ["applied_at", "datetime(6)"],
];

const progressColumns: readonly (readonly [string, string])[] = [
  ["id", "int"],
  ["sha256", "char(64)"],
  ["direction", "varchar(4)"],
  ["statements_total", "int"],
  ["statements_done", "int"],
  ["database_json", "longtext"],
  ["catalog_json", "longtext"],
  ["last_error", "text"],
  ["updated_at", "datetime(6)"],
];

const validationRows = (table: string): Row[] =>
  (table === "__uncutsql_migrations" ? historyColumns : progressColumns).map(
    ([name, type], index) => ({
      col_key: index === 0 ? "PRI" : "",
      coll: /^(char|varchar|text|longtext)\b/.test(type) ? "utf8mb4_bin" : null,
      dflt: null,
      extra: "",
      generation: "",
      name,
      nullable: name === "last_error" ? "YES" : "NO",
      type,
    }),
  );

const unquote = (value: string): string => value.replaceAll("''", "'").replaceAll("\\\\", "\\");

const EMPTY_SNAPSHOT = JSON.stringify({ namespaces: [], tables: [] });

/** A scripted history row of `migration`, as the history table writes it. */
export const historyRow = (migration: MigrationSource): Row => ({
  catalog_json: "{}",
  database_json: EMPTY_SNAPSHOT,
  dialect: "mysql",
  format_version: 1,
  id: migration.id,
  server_version: "8.4.13",
  sha256: migration.sha256,
});

/** A scripted progress row of `migration` in `direction` after `done` of `total` statements. */
export const progressRow = (
  migration: MigrationSource,
  direction: "down" | "up",
  done: number,
  total: number,
): Row => ({
  catalog_json: "{}",
  database_json: EMPTY_SNAPSHOT,
  direction,
  id: migration.id,
  last_error: null,
  sha256: migration.sha256,
  statements_done: done,
  statements_total: total,
});

export interface FakeServer {
  readonly open: (options: ConnectionOptions) => Promise<DriverConnection>;
  /** The options of every connection the driver opened. */
  readonly openedWith: ConnectionOptions[];
  readonly statements: string[];
}

export const fakeServer = (
  answer: (sql: string, statements: readonly string[]) => readonly Row[] | undefined,
  init: {
    catalogIdentityRows?: Row[];
    connectionDb?: string;
    existingTables?: string[];
    historyRows?: Row[];
    lowerCaseTableNames?: number;
    /** Consulted before every other answer; it may throw, as a failing statement would. */
    override?: (sql: string) => readonly Row[] | undefined;
    progressRow?: Row;
  } = {},
): FakeServer => {
  const statements: string[] = [];
  const openedWith: ConnectionOptions[] = [];
  const historyRows = [...(init.historyRows ?? [])];
  const existingTables = new Set(init.existingTables ?? []);
  let currentProgress = init.progressRow;
  // The progress row as of the open transaction's start: a rollback, or the end of the session,
  // restores it.
  let transaction: { readonly progress: Row | undefined } | undefined;
  const rollBack = () => {
    if (transaction !== undefined) {
      currentProgress = transaction.progress;
      transaction = undefined;
    }
  };
  // The introspection and fingerprint statements for the managed databases only: the connection
  // database `shop` and the desired namespace `app`. The external database must never appear.
  const managed = databaseList(["shop", "app"]);
  const introspection = new Map(
    Object.entries(mysqlProfile.introspection.queries(managed)).map(([key, sql]) => [sql, key]),
  );
  const fingerprint = new Set(Object.values(mysqlProfile.fingerprint(managed)));
  const rowsFor = (sql: string): readonly Row[] => {
    // Session setup, version, identity and locks.
    if (sql === "SELECT @@SESSION.lock_wait_timeout AS lock_wait_timeout") {
      return [{ lock_wait_timeout: 31536000 }];
    }
    if (sql.startsWith("SELECT @@SESSION.character_set_client")) {
      return [
        {
          character_set_client: "utf8mb4",
          character_set_connection: "utf8mb4",
          character_set_results: "utf8mb4",
          collation_connection: "utf8mb4_0900_ai_ci",
          foreign_key_checks: 1,
          lock_wait_timeout: 5,
          sql_mode: sessionSqlMode,
        },
      ];
    }
    if (sql.startsWith("SET ")) {
      return [];
    }
    if (sql === "SELECT VERSION() AS version") {
      return [{ version: "8.4.13" }];
    }
    if (
      sql === "SELECT DATABASE() AS db, @@GLOBAL.lower_case_table_names AS lower_case_table_names"
    ) {
      return [
        {
          db: init.connectionDb ?? "shop",
          lower_case_table_names: init.lowerCaseTableNames ?? 0,
        },
      ];
    }
    if (sql === connectionCatalogIdentityQuery) {
      // The catalog spellings, read independently of DATABASE(): by default the connection
      // database `shop` is flagged current alongside the managed `app` and external
      // `ext_words` schemas; tests script other spellings through init.catalogIdentityRows.
      return (
        init.catalogIdentityRows ?? [
          { is_current: 0, name: "app" },
          { is_current: 0, name: "ext_words" },
          { is_current: 1, name: init.connectionDb ?? "shop" },
        ]
      );
    }
    if (sql.startsWith("SELECT GET_LOCK(")) {
      return [{ acquired: 1 }];
    }
    if (sql.startsWith("SELECT RELEASE_LOCK(")) {
      return [];
    }
    // Introspection and fingerprint of the managed databases.
    if (sql === "SELECT DATABASE() AS db") {
      return [{ db: "shop" }];
    }
    if (
      sql ===
      "SELECT DATABASE() AS db, @@character_set_server AS charset, @@collation_server AS coll"
    ) {
      return [{ charset: "utf8mb4", coll: "utf8mb4_0900_ai_ci", db: "shop" }];
    }
    const introspected = introspection.get(sql);
    if (introspected !== undefined) {
      return introspected === "schemata"
        ? [{ charset: "utf8mb4", coll: "utf8mb4_0900_ai_ci", name: "shop" }]
        : [];
    }
    if (fingerprint.has(sql)) {
      return [];
    }
    // History and progress table validation, reads and writes.
    if (sql.startsWith("SELECT TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES")) {
      const table = /TABLE_NAME = '([^']+)'/.exec(sql)?.[1] ?? "";
      return existingTables.has(table) ? [{ type: "BASE TABLE" }] : [];
    }
    if (
      sql.includes("GENERATION_EXPRESSION AS generation") &&
      sql.includes("TABLE_SCHEMA = DATABASE()")
    ) {
      const table = /TABLE_NAME = '([^']+)'/.exec(sql)?.[1] ?? "";
      return existingTables.has(table) ? validationRows(table) : [];
    }
    const historyRead = /FROM `__uncutsql_migrations` ORDER BY id DESC LIMIT (\d+)/.exec(sql);
    if (historyRead) {
      return [...historyRows].reverse().slice(0, Number(historyRead[1]));
    }
    if (sql.includes("FROM `__uncutsql_progress` ORDER BY id")) {
      return currentProgress === undefined ? [] : [currentProgress];
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS `__uncutsql_migrations`")) {
      existingTables.add("__uncutsql_migrations");
      return [];
    }
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS `__uncutsql_progress`")) {
      existingTables.add("__uncutsql_progress");
      return [];
    }
    if (sql === "START TRANSACTION") {
      transaction = { progress: currentProgress };
      return [];
    }
    if (sql === "COMMIT") {
      transaction = undefined;
      return [];
    }
    if (sql === "ROLLBACK") {
      rollBack();
      return [];
    }
    // A statement group's reads: the target's engine, the progress update's count, warnings.
    if (sql.startsWith("SELECT ENGINE AS engine")) {
      return [{ engine: "InnoDB" }];
    }
    if (sql === "SELECT ROW_COUNT() AS affected") {
      return [{ affected: 1 }];
    }
    if (sql === "SHOW WARNINGS") {
      return [];
    }
    const progressInsert =
      /INSERT INTO `__uncutsql_progress`[\s\S]*?VALUES \(\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*(\d+),\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*NULL,\s*UTC_TIMESTAMP\(6\)\s*\)/.exec(
        sql,
      );
    if (progressInsert) {
      currentProgress = {
        catalog_json: unquote(progressInsert[7]!),
        database_json: unquote(progressInsert[6]!),
        direction: unquote(progressInsert[3]!),
        id: Number(progressInsert[1]),
        last_error: null,
        sha256: unquote(progressInsert[2]!),
        statements_done: Number(progressInsert[5]),
        statements_total: Number(progressInsert[4]),
      };
      return [];
    }
    const progressUpdate = /UPDATE `__uncutsql_progress` SET statements_done = (\d+)/.exec(sql);
    if (progressUpdate) {
      if (currentProgress !== undefined) {
        currentProgress = { ...currentProgress, statements_done: Number(progressUpdate[1]) };
      }
      return [];
    }
    if (sql.startsWith("UPDATE `__uncutsql_progress` SET last_error")) {
      return [];
    }
    const historyInsert =
      /INSERT INTO `__uncutsql_migrations`[\s\S]*?VALUES \(\s*(\d+),\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*1,\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*'((?:[^']|'')*)',\s*UTC_TIMESTAMP\(6\)\s*\)/.exec(
        sql,
      );
    if (historyInsert) {
      historyRows.push({
        catalog_json: unquote(historyInsert[5]!),
        database_json: unquote(historyInsert[4]!),
        dialect: unquote(historyInsert[3]!),
        format_version: 1,
        id: Number(historyInsert[1]),
        server_version: unquote(historyInsert[6]!),
        sha256: unquote(historyInsert[2]!),
      });
      return [];
    }
    if (sql.startsWith("DELETE FROM `__uncutsql_progress`")) {
      currentProgress = undefined;
      return [];
    }
    const historyDelete = /DELETE FROM `__uncutsql_migrations` WHERE id = (\d+)/.exec(sql);
    if (historyDelete) {
      const id = Number(historyDelete[1]);
      const index = historyRows.findIndex((row) => row["id"] === id);
      if (index >= 0) {
        historyRows.splice(index, 1);
      }
      return [];
    }
    const answered = answer(sql, statements);
    if (answered === undefined) {
      throw new Error(`unexpected statement: ${sql}`);
    }
    return answered;
  };
  const connection: DriverConnection = {
    destroy: () => {},
    end: async () => {},
    query: async (sql) => {
      statements.push(sql);
      return [init.override?.(sql) ?? rowsFor(sql)];
    },
  };
  return {
    open: async (options) => {
      openedWith.push(options);
      rollBack();
      return connection;
    },
    openedWith,
    statements,
  };
};
