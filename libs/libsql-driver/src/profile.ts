import { statSync } from "node:fs";

import { Effect } from "effect";
import Database from "libsql";

import { lowercaseAscii } from "@uncutsql/core/utils";
import { dialect } from "@uncutsql/libsql";
import type { LibsqlStatement } from "@uncutsql/libsql";
import { SqliteExecutionError, sqliteInternalObjects } from "@uncutsql/sqlite-driver";
import type { SqliteConnection, SqliteProfile } from "@uncutsql/sqlite-driver";

import { library, runScriptBody } from "./script.ts";

/** `sqlite_source_id()` of libSQL 0.9.30, embedded by `libsql` 0.5.29 (ADR 0017 Decision 1, L2). */
export const pinnedSourceId =
  "2024-01-30 16:01:20 e876e51a0ed5c5b3126f52e532044363a014bc594cfefa87ffb5b82257ccalt1";

/** The refusal of remote targets (ADR 0017 Decision 5, L12). */
export const remoteTargetMessage =
  "remote libSQL servers belong to a provider target, which uncutsql does not support yet";

/** `libsql://`, `http(s)://` and `ws(s)://` targets. */
export const isRemoteTarget = (target: string): boolean =>
  /^(?:libsql|https?|wss?):\/\//i.test(target.trim());

/** `sqlite_source_id()` equals the pinned id; otherwise both ids are reported. */
export const checkEngine = (
  connection: SqliteConnection,
): Effect.Effect<void, SqliteExecutionError> =>
  Effect.gen(function* () {
    const sourceId = yield* library(() => connection.get("SELECT sqlite_source_id() AS id")?.id);
    if (sourceId !== pinnedSourceId) {
      return yield* new SqliteExecutionError({
        message: `Unsupported libSQL engine: sqlite_source_id() is ${JSON.stringify(sourceId)}, expected ${JSON.stringify(pinnedSourceId)} (libsql 0.5.29)`,
      });
    }
  });

/**
 * `sqlite_*`, the history table, and libSQL's vector index shadow objects (L7): the
 * `<index>_shadow` table and `<index>_shadow_idx` index of each vector index, and
 * `libsql_vector_meta_shadow`, which stays after the last vector index is dropped.
 */
export const libsqlInternalObjects: SqliteProfile["internalObjects"] = (object, context) => {
  if (sqliteInternalObjects(object, context)) {
    return true;
  }
  const name = lowercaseAscii(object.name);
  if (object.type === "table" && name === "libsql_vector_meta_shadow") {
    return true;
  }
  const owner =
    object.type === "table"
      ? name.match(/^(.+)_shadow$/)?.[1]
      : object.type === "index"
        ? name.match(/^(.+)_shadow_idx$/)?.[1]
        : undefined;
  return (
    owner !== undefined &&
    context.objects.some(
      (candidate) =>
        candidate.type === "index" &&
        lowercaseAscii(candidate.name) === owner &&
        /\blibsql_vector_idx\b["`\]]?\s*\(/i.test(
          String((candidate as { sql?: unknown }).sql ?? ""),
        ),
    )
  );
};

/**
 * Rows as plain objects of their columns: `libsql` adds a `_metadata` field to object rows, so
 * rows are read raw and keyed by column name.
 */
const rows = (
  database: Database.Database,
  sql: string,
  parameters: readonly unknown[],
  limit?: 1,
): Record<string, unknown>[] => {
  const statement = database.prepare(sql).raw(true);
  const names = statement.columns().map((column) => column.name);
  const values = (
    limit
      ? [statement.get(...parameters)].filter((row) => row !== undefined)
      : statement.all(...parameters)
  ) as unknown[][];
  return values.map((row) => Object.fromEntries(names.map((name, index) => [name, row[index]])));
};

/** A `libsql` database behind the minimal connection. */
const libsqlConnection = (database: Database.Database): SqliteConnection => ({
  all: (sql, ...parameters) => rows(database, sql, parameters),
  close: () => {
    // `close` leaves the connection open until its statements are collected, with its locks:
    // end an open transaction first (extract reads inside one).
    try {
      if (database.inTransaction) {
        database.exec("ROLLBACK");
      }
    } finally {
      database.close();
    }
  },
  exec: (sql) => {
    database.exec(sql);
  },
  get: (sql, ...parameters) => rows(database, sql, parameters, 1)[0],
  inTransaction: () => database.inTransaction,
  run: (sql, ...parameters) => {
    database.prepare(sql).run(...parameters);
  },
});

/**
 * Opens `target` with `libsql`. Read access is not enforced by the open option, which does not
 * prevent writes (L11): the protocol does not write on `"read"` connections. They require an
 * existing file, so that reading never creates one.
 */
export const connector = (
  target: string,
  access: "read" | "write",
): Effect.Effect<SqliteConnection, SqliteExecutionError> =>
  Effect.gen(function* () {
    if (isRemoteTarget(target)) {
      return yield* new SqliteExecutionError({ message: remoteTargetMessage });
    }
    if (
      access === "read" &&
      target !== ":memory:" &&
      !(yield* library(() => statSync(target).isFile()))
    ) {
      return yield* new SqliteExecutionError({ message: "Expected an existing database file" });
    }
    return libsqlConnection(yield* library(() => new Database(target, { timeout: 5000 })));
  });

/** The libSQL profile of `sqliteExecutor` (ADR 0017 Decision 5). */
export const libsqlProfile: SqliteProfile<SqliteConnection, readonly LibsqlStatement[]> = {
  checkEngine,
  connector,
  dialect,
  internalObjects: libsqlInternalObjects,
  runScriptBody,
};
