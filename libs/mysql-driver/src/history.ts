// The history and progress tables and the migration lock of ADR 0010 Decisions 3 and 7. Both tables
// live in the connection's database; they are created after the lock and the emptiness check, and
// validated from INFORMATION_SCHEMA.COLUMNS before every read, as the PostgreSQL driver does.
import { createHash } from "node:crypto";

import { Console, Effect } from "effect";

import { decodeDatabaseSchema } from "@uncutsql/core";
import type { DatabaseSchema, MigrationSource } from "@uncutsql/core";

import type { CatalogFingerprint } from "./catalog.ts";
import { foldConnectionName } from "./connection.ts";
import type { MysqlConnection, MysqlSession } from "./connection.ts";
import { describeCause, MysqlExecutionError } from "./error.ts";
import { mysqlIntrospection, query, quoteString, text } from "./inspect.ts";
import type { MysqlIntrospection } from "./inspect.ts";
import type { MysqlLockRules } from "./profile.ts";

/** The history fields of a driver profile: the dialect name and how columns read back. */
export interface HistoryRules {
  /** The `dialect` value the executor writes and requires in every history row. */
  readonly dialect: string;
  readonly introspection: Pick<MysqlIntrospection, "columnDefault" | "parseColumnType">;
}

/** MySQL's history rules: `dialect = 'mysql'`. */
const mysqlHistoryRules: HistoryRules = Object.freeze({
  dialect: "mysql",
  introspection: mysqlIntrospection,
});

const historyTable = "__uncutsql_migrations";
const progressTable = "__uncutsql_progress";

const tableOptions = "ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin";

const historyDdl = `CREATE TABLE IF NOT EXISTS \`${historyTable}\` (
  id INT NOT NULL PRIMARY KEY CHECK (id > 0),
  sha256 CHAR(64) NOT NULL,
  dialect VARCHAR(64) NOT NULL,
  format_version INT NOT NULL,
  database_json LONGTEXT NOT NULL,
  catalog_json LONGTEXT NOT NULL,
  server_version VARCHAR(64) NOT NULL,
  applied_at DATETIME(6) NOT NULL
) ${tableOptions}`;

const progressDdl = `CREATE TABLE IF NOT EXISTS \`${progressTable}\` (
  id INT NOT NULL PRIMARY KEY,
  sha256 CHAR(64) NOT NULL,
  direction VARCHAR(4) NOT NULL,
  statements_total INT NOT NULL,
  statements_done INT NOT NULL,
  database_json LONGTEXT NOT NULL,
  catalog_json LONGTEXT NOT NULL,
  last_error TEXT NULL,
  updated_at DATETIME(6) NOT NULL
) ${tableOptions}`;

/** Name, `COLUMN_TYPE` and nullability of each column, in order. */
type Columns = readonly (readonly [string, string, boolean])[];

const historyColumns: Columns = [
  ["id", "int", false],
  ["sha256", "char(64)", false],
  ["dialect", "varchar(64)", false],
  ["format_version", "int", false],
  ["database_json", "longtext", false],
  ["catalog_json", "longtext", false],
  ["server_version", "varchar(64)", false],
  ["applied_at", "datetime(6)", false],
];

const progressColumns: Columns = [
  ["id", "int", false],
  ["sha256", "char(64)", false],
  ["direction", "varchar(4)", false],
  ["statements_total", "int", false],
  ["statements_done", "int", false],
  ["database_json", "longtext", false],
  ["catalog_json", "longtext", false],
  ["last_error", "text", true],
  ["updated_at", "datetime(6)", false],
];

const textTypes = /^(char|varchar|text|longtext)\b/;

const fail = (message: string) => Effect.fail(new MysqlExecutionError({ message }));

/** A recorded state: the canonical live model and the catalog fingerprint. */
export interface HistoryState {
  readonly fingerprint: CatalogFingerprint;
  /** The `VERSION()` that recorded the state, undefined for the empty database. */
  readonly serverVersion: string | undefined;
  readonly snapshot: DatabaseSchema;
}

export interface History {
  readonly lastId: number;
  /** The state before the latest row (read for rollback only). */
  readonly previous: HistoryState;
  readonly sha256: string | null;
  readonly tip: HistoryState;
}

/** The progress row of an unfinished migration. */
export interface Progress {
  readonly direction: "down" | "up";
  readonly id: number;
  readonly lastError: string | undefined;
  readonly sha256: string;
  /** The recorded state after `statementsDone`. */
  readonly state: LiveState;
  readonly statementsDone: number;
  readonly statementsTotal: number;
}

/** The canonical model of an empty connection database. */
const emptySchema: DatabaseSchema = { namespaces: [], tables: [] };

const empty: HistoryState = { fingerprint: {}, serverVersion: undefined, snapshot: emptySchema };

/** The live state written to history and progress rows. */
export interface LiveState {
  readonly fingerprint: CatalogFingerprint;
  readonly snapshot: DatabaseSchema;
}

/**
 * Validates `table` when it exists: a base table whose columns match `columns` (type, nullability,
 * no default, extra or generation, `id` alone as primary key, utf8mb4_bin text). Types compare
 * through the rules' `COLUMN_TYPE` parser and defaults through their reader. Returns whether it
 * exists.
 */
const validateTable = (
  session: MysqlSession,
  rules: HistoryRules,
  table: string,
  columns: Columns,
  label: string,
) =>
  Effect.gen(function* () {
    const { columnDefault, parseColumnType } = rules.introspection;
    const typeOf = (type: string) => {
      const parsed = parseColumnType(type);
      return parsed === undefined ? undefined : JSON.stringify(parsed);
    };
    const [object] = yield* query(
      session,
      `SELECT TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${quoteString(table)}`,
      `Inspect the ${label} table`,
    );
    if (object === undefined) {
      return false;
    }
    if (text(object["type"]) !== "BASE TABLE") {
      return yield* fail(`The reserved ${label} name ${table} is not a table`);
    }
    const rows = yield* query(
      session,
      `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
          COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLUMN_KEY AS col_key,
          GENERATION_EXPRESSION AS generation, COLLATION_NAME AS coll
        FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${quoteString(table)}
        ORDER BY ORDINAL_POSITION`,
      `Validate the ${label} table`,
    );
    if (
      rows.length !== columns.length ||
      rows.some((row, index) => {
        const [name, type, nullable] = columns[index]!;
        const actual = typeOf(text(row["type"]).toLowerCase());
        const extra = text(row["extra"]);
        return (
          text(row["name"]) !== name ||
          actual === undefined ||
          actual !== typeOf(type) ||
          text(row["nullable"]) !== (nullable ? "YES" : "NO") ||
          columnDefault({
            columnDefault: row["dflt"] === null ? undefined : text(row["dflt"]),
            extra,
            typeName: type.replace(/\(.*$/, ""),
          }) !== undefined ||
          extra !== "" ||
          text(row["generation"]) !== "" ||
          text(row["col_key"]) !== (index === 0 ? "PRI" : "") ||
          (textTypes.test(type) && text(row["coll"]) !== "utf8mb4_bin")
        );
      })
    ) {
      return yield* fail(`Unrecognized ${label} table format`);
    }
    return true;
  });

const validateHistoryTable = (session: MysqlSession, rules: HistoryRules) =>
  validateTable(session, rules, historyTable, historyColumns, "applied-history");

const validateProgressTable = (session: MysqlSession, rules: HistoryRules) =>
  validateTable(session, rules, progressTable, progressColumns, "migration-progress");

/** Creates the missing tables, then validates both. */
export const createTables = (
  session: MysqlSession,
  rules: HistoryRules = mysqlHistoryRules,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    yield* query(session, historyDdl, "Initialize applied history");
    yield* query(session, progressDdl, "Initialize migration progress");
    yield* validateHistoryTable(session, rules);
    yield* validateProgressTable(session, rules);
  });

const mismatch = () =>
  fail(
    "Applied migration history is not a matching prefix of the supplied files (ID, checksum, dialect or version mismatch)",
  );

const decodeState = (row: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const decodeFailure = (reason: string) =>
      new MysqlExecutionError({ message: `Decode applied schema snapshot: ${reason}` });
    const parse = (json: string) =>
      Effect.try({
        catch: (cause) => decodeFailure(describeCause(cause)),
        try: (): unknown => JSON.parse(json),
      });
    const fingerprint = yield* parse(text(row["catalog_json"]));
    if (
      typeof fingerprint !== "object" ||
      fingerprint === null ||
      Array.isArray(fingerprint) ||
      Object.values(fingerprint).some((value) => typeof value !== "string")
    ) {
      return yield* decodeFailure("Expected a catalog fingerprint");
    }
    const parsed = {
      database: yield* parse(text(row["database_json"])),
      fingerprint: fingerprint as CatalogFingerprint,
    };
    const snapshot = yield* decodeDatabaseSchema(parsed.database).pipe(
      Effect.mapError((error) => new MysqlExecutionError({ message: error.message })),
    );
    return {
      fingerprint: parsed.fingerprint,
      serverVersion: text(row["server_version"]),
      snapshot,
    } satisfies HistoryState;
  });

/**
 * Reads the latest history row, or the latest two with `down`. Without the table, the history is
 * empty. The columns of both tables, the IDs, checksums, dialect (`rules.dialect`) and format
 * version are validated.
 */
export const readHistory = (
  session: MysqlSession,
  down: boolean,
  rules: HistoryRules = mysqlHistoryRules,
): Effect.Effect<History, MysqlExecutionError> =>
  Effect.gen(function* () {
    yield* validateProgressTable(session, rules);
    if (!(yield* validateHistoryTable(session, rules))) {
      return { lastId: 0, previous: empty, sha256: null, tip: empty };
    }
    const rows = (yield* query(
      session,
      `SELECT id, sha256, dialect, format_version, database_json, catalog_json, server_version
        FROM \`${historyTable}\` ORDER BY id DESC LIMIT ${down ? 2 : 1}`,
      "Read applied history",
    )).toReversed();
    if (
      rows.some((row, index) => {
        const id = row["id"];
        return (
          typeof id !== "number" ||
          !Number.isSafeInteger(id) ||
          id < 1 ||
          (down && index === 0 && rows.length === 1 && id !== 1) ||
          (index > 0 && rows[index - 1]?.["id"] !== id - 1) ||
          !/^[0-9a-f]{64}$/.test(text(row["sha256"])) ||
          text(row["dialect"]) !== rules.dialect ||
          row["format_version"] !== 1
        );
      })
    ) {
      return yield* mismatch();
    }
    let tip = empty;
    let previous = empty;
    for (const row of rows) {
      previous = tip;
      tip = yield* decodeState(row);
    }
    const last = rows.at(-1);
    return {
      lastId: Number(last?.["id"] ?? 0),
      previous,
      sha256: last ? text(last["sha256"]) : null,
      tip,
    };
  });

/** The progress row, if any. The table is validated when it exists. */
export const readProgress = (
  session: MysqlSession,
  rules: HistoryRules = mysqlHistoryRules,
): Effect.Effect<Progress | undefined, MysqlExecutionError> =>
  Effect.gen(function* () {
    if (!(yield* validateProgressTable(session, rules))) {
      return undefined;
    }
    const rows = yield* query(
      session,
      `SELECT id, sha256, direction, statements_done, statements_total, database_json,
          catalog_json, last_error
        FROM \`${progressTable}\` ORDER BY id`,
      "Read migration progress",
    );
    const [row] = rows;
    if (row === undefined) {
      return undefined;
    }
    if (rows.length > 1) {
      return yield* fail("The migration-progress table holds more than one row");
    }
    const [id, done, total] = [row["id"], row["statements_done"], row["statements_total"]];
    const direction = text(row["direction"]);
    if (
      typeof id !== "number" ||
      typeof done !== "number" ||
      typeof total !== "number" ||
      id < 1 ||
      done < 0 ||
      done > total ||
      (direction !== "up" && direction !== "down") ||
      !/^[0-9a-f]{64}$/.test(text(row["sha256"]))
    ) {
      return yield* fail("Unrecognized migration-progress row");
    }
    const { fingerprint, snapshot } = yield* decodeState(row);
    return {
      direction,
      id,
      lastError: row["last_error"] === null ? undefined : text(row["last_error"]),
      sha256: text(row["sha256"]),
      state: { fingerprint, snapshot },
      statementsDone: done,
      statementsTotal: total,
    };
  });

const json = (value: unknown): string => quoteString(JSON.stringify(value));

/** Runs `statements` in one `START TRANSACTION … COMMIT`, rolled back on failure. */
const transaction = (session: MysqlSession, label: string, statements: readonly string[]) =>
  Effect.gen(function* () {
    yield* query(session, "START TRANSACTION", label);
    for (const statement of statements) {
      yield* query(session, statement, label);
    }
    yield* query(session, "COMMIT", label);
  }).pipe(
    Effect.tapError(() => Effect.promise(() => session.query("ROLLBACK").catch(() => undefined))),
  );

/** Inserts the progress row of `migration` at `statements_done = 0`. */
export const startProgress = (
  session: MysqlSession,
  migration: MigrationSource,
  direction: "up" | "down",
  total: number,
  state: LiveState,
): Effect.Effect<void, MysqlExecutionError> =>
  transaction(session, "Record migration progress", [
    `INSERT INTO \`${progressTable}\` (id, sha256, direction, statements_total, statements_done,
      database_json, catalog_json, last_error, updated_at)
    VALUES (${migration.id}, ${quoteString(migration.sha256)}, ${quoteString(direction)}, ${total}, 0,
      ${json(state.snapshot)}, ${json(state.fingerprint)}, NULL, UTC_TIMESTAMP(6))`,
  ]);

const progressUpdate = (id: number, done: number, state: LiveState): string =>
  `UPDATE \`${progressTable}\` SET statements_done = ${done},
      database_json = ${json(state.snapshot)}, catalog_json = ${json(state.fingerprint)},
      last_error = NULL, updated_at = UTC_TIMESTAMP(6)
    WHERE id = ${id}`;

/** Moves the progress row to `done` statements with the live state after them. */
export const updateProgress = (
  session: MysqlSession,
  id: number,
  done: number,
  state: LiveState,
): Effect.Effect<void, MysqlExecutionError> =>
  transaction(session, "Record migration progress", [progressUpdate(id, done, state)]);

/**
 * The same update inside the open transaction of a statement group, which must change exactly the
 * progress row.
 */
export const updateProgressInGroup = (
  session: MysqlSession,
  id: number,
  done: number,
  state: LiveState,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const label = "Record migration progress";
    yield* query(session, progressUpdate(id, done, state), label);
    const [row] = yield* query(session, "SELECT ROW_COUNT() AS affected", label);
    if (Number(row?.["affected"]) !== 1) {
      return yield* fail(`${label}: expected to change one row, not ${String(row?.["affected"])}`);
    }
  });

/** Records the error that stopped the migration in its progress row. */
export const recordProgressError = (
  session: MysqlSession,
  id: number,
  message: string,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.asVoid(
    query(
      session,
      `UPDATE \`${progressTable}\` SET last_error = ${quoteString(message)},
        updated_at = UTC_TIMESTAMP(6) WHERE id = ${id}`,
      "Record the migration error",
    ),
  );

/** Deletes the progress row of a migration that is abandoned before any effect (Decision 4). */
export const deleteProgress = (
  session: MysqlSession,
  id: number,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.asVoid(
    query(
      session,
      `DELETE FROM \`${progressTable}\` WHERE id = ${id}`,
      "Delete the migration progress",
    ),
  );

/** One history row to write. */
export interface HistoryRow {
  readonly migration: MigrationSource;
  readonly serverVersion: string;
  readonly state: LiveState;
}

const historyInsert = ({ migration, serverVersion, state }: HistoryRow, dialect: string): string =>
  `INSERT INTO \`${historyTable}\` (id, sha256, dialect, format_version, database_json,
      catalog_json, server_version, applied_at)
    VALUES (${migration.id}, ${quoteString(migration.baselineCheckpoint ?? migration.sha256)},
      ${quoteString(dialect)}, 1, ${json(state.snapshot)}, ${json(state.fingerprint)},
      ${quoteString(serverVersion)}, UTC_TIMESTAMP(6))`;

/** Inserts the history rows of an adopted prefix in one transaction. */
export const recordHistory = (
  session: MysqlSession,
  rows: readonly HistoryRow[],
  dialect: string,
): Effect.Effect<void, MysqlExecutionError> =>
  transaction(
    session,
    "Record adopted history",
    rows.map((row) => historyInsert(row, dialect)),
  );

/**
 * Completes a migration in one transaction: inserts its history row (up) or deletes it (down), and
 * deletes the progress row.
 */
export const finishMigration = (
  session: MysqlSession,
  direction: "up" | "down",
  migration: MigrationSource,
  state: LiveState,
  serverVersion: string,
  dialect: string = mysqlHistoryRules.dialect,
): Effect.Effect<void, MysqlExecutionError> =>
  transaction(
    session,
    direction === "up" ? "Record applied migration" : "Record rolled back migration",
    [
      direction === "up"
        ? historyInsert({ migration, serverVersion, state }, dialect)
        : `DELETE FROM \`${historyTable}\` WHERE id = ${migration.id}`,
      `DELETE FROM \`${progressTable}\` WHERE id = ${migration.id}`,
    ],
  );

// ---------------------------------------------------------------------------
// The migration lock (Decision 7, "The lock").

/**
 * `uncutsql:` and the first 32 hex digits of the SHA-256 of the connection's database name,
 * folded by the shared connection-name fold: lower-cased unless `lower_case_table_names = 0`.
 * The bytes are unchanged from the fold this always used.
 */
export const lockName = (database: string, lowerCaseTableNames: number): string =>
  `uncutsql:${createHash("sha256")
    .update(foldConnectionName(database, lowerCaseTableNames), "utf8")
    .digest("hex")
    .slice(0, 32)}`;

const lockWaitMessage = (database: string): string =>
  `Waiting for the migration lock of database ${database}: another uncutsql run, or a statement of an interrupted run, holds it.`;

/** Runs one `GET_LOCK` statement: whether it took the lock, `false` when its timeout passed. */
const getLock = (
  session: MysqlSession,
  database: string,
  sql: string,
): Effect.Effect<boolean, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [row] = yield* query(session, sql, "Acquire the migration lock");
    const acquired = row?.["acquired"];
    if (acquired === null || acquired === undefined) {
      return yield* fail(`Acquire the migration lock of database ${database}: GET_LOCK is NULL`);
    }
    return Number(acquired) === 1;
  });

/** Takes the session-level lock if it is free, without waiting. */
export const tryAcquireLock = (
  session: MysqlSession,
  database: string,
  name: string,
): Effect.Effect<boolean, MysqlExecutionError> =>
  getLock(session, database, `SELECT GET_LOCK(${quoteString(name)}, 0) AS acquired`);

/**
 * Takes the session-level lock, waiting until it is released (ADR 0039). A held lock is reported
 * once, to `onLockWait` or on stderr. Interrupting the wait destroys the connection, which ending
 * would not: `COM_QUIT` waits behind the pending `GET_LOCK`.
 */
export const acquireLock = (
  session: MysqlConnection,
  database: string,
  name: string,
  rules: MysqlLockRules,
  onLockWait: (message: string) => Effect.Effect<void> = Console.error,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const lock = quoteString(name);
    if (yield* tryAcquireLock(session, database, name)) {
      return;
    }
    yield* onLockWait(lockWaitMessage(database));
    const wait = rules.withoutTimeLimit(`SELECT GET_LOCK(${lock}, ${rules.timeout}) AS acquired`);
    const attempt = getLock(session, database, wait).pipe(
      Effect.onInterrupt(() => Effect.sync(() => session.destroy())),
    );
    // Only a positive timeout can pass: the wait is then issued again.
    while (!(yield* attempt)) {}
  });

/**
 * Takes the lock as `adopt` does: waits at most the session's `lock_wait_timeout`, then fails.
 * Interrupting the wait destroys the connection, as for {@link acquireLock}.
 */
export const acquireLockWithin = (
  session: MysqlConnection,
  database: string,
  name: string,
  rules: MysqlLockRules,
): Effect.Effect<void, MysqlExecutionError> =>
  Effect.gen(function* () {
    const [row] = yield* query(
      session,
      "SELECT @@SESSION.lock_wait_timeout AS timeout",
      "Read lock_wait_timeout",
    );
    const wait = rules.withoutTimeLimit(
      `SELECT GET_LOCK(${quoteString(name)}, ${Number(row?.["timeout"])}) AS acquired`,
    );
    const acquired = yield* getLock(session, database, wait).pipe(
      Effect.onInterrupt(() => Effect.sync(() => session.destroy())),
    );
    if (!acquired) {
      return yield* fail(
        `Another uncutsql run, or a statement of an interrupted run, holds the migration lock of database ${database}; retry when it has finished`,
      );
    }
  });

/** Releases the lock; the end of the session would release it too. */
export const releaseLock = (session: MysqlSession, name: string): Effect.Effect<void> =>
  Effect.promise(() =>
    session.query(`SELECT RELEASE_LOCK(${quoteString(name)})`).catch(() => undefined),
  ).pipe(Effect.asVoid);
