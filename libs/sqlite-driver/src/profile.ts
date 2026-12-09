import { DatabaseSync } from "node:sqlite";

import { Effect } from "effect";

import type { DatabaseSchema } from "@uncutsql/core";
import { lowercaseAscii } from "@uncutsql/core/utils";
import { dialect as sqliteDialect } from "@uncutsql/sqlite";
import type { Statement } from "@uncutsql/sqlite";

import { library } from "./error.ts";
import type { SqliteExecutionError } from "./error.ts";
import { executeScriptBody } from "./script.ts";

export type SqliteValue = null | number | bigint | string | Uint8Array;
export type SqliteRow = Readonly<Record<string, unknown>>;

/** The minimal connection the migration protocol drives. Each call runs one statement, except `exec`. */
export interface SqliteConnection {
  readonly all: (sql: string, ...parameters: readonly SqliteValue[]) => readonly SqliteRow[];
  readonly close: () => void;
  readonly exec: (sql: string) => void;
  readonly get: (sql: string, ...parameters: readonly SqliteValue[]) => SqliteRow | undefined;
  /** Whether a transaction is open, so cleanup rolls back only what SQLite has not already. */
  readonly inTransaction: () => boolean;
  readonly run: (sql: string, ...parameters: readonly SqliteValue[]) => void;
}

/** One `sqlite_schema` row of the inspected database. */
export interface SchemaObject {
  readonly name: string;
  readonly type: string;
}

/** The part of a dialect record the protocol uses: history rows carry `name`. */
export interface SqliteProfileDialect<Ast> {
  readonly name: string;
  readonly parse: (source: string) => Effect.Effect<Ast, { readonly message: string }>;
  readonly toDatabaseSchema: (
    ast: Ast,
  ) => Effect.Effect<DatabaseSchema, { readonly message: string }>;
}

/** What `sqliteExecutor` delegates to the SQL library and the dialect (ADR 0017 Decision 5). */
export interface SqliteProfile<C extends SqliteConnection = SqliteConnection, Ast = unknown> {
  /** Run after every open; fail to refuse the engine. */
  readonly checkEngine?: (connection: C) => Effect.Effect<void, SqliteExecutionError>;
  /**
   * Open a file, or `:memory:` for replay. `"read"` connections are only read by the protocol,
   * whether or not the library enforces it.
   */
  readonly connector: (
    target: string,
    access: "read" | "write",
  ) => Effect.Effect<C, SqliteExecutionError>;
  readonly dialect: SqliteProfileDialect<Ast>;
  /** Objects excluded from inspection, extraction and compaction. */
  readonly internalObjects: (
    object: SchemaObject,
    context: { readonly historyName: string; readonly objects: readonly SchemaObject[] },
  ) => boolean;
  /**
   * Run one migration script's body inside the driver's open transaction: accept its
   * `PRAGMA foreign_keys` / `BEGIN` … `COMMIT` envelope without running it, refuse anything else
   * outside it, and refuse access to the history table.
   */
  readonly runScriptBody: (
    connection: C,
    sql: string,
    historyName: string,
  ) => Effect.Effect<void, SqliteExecutionError>;
}

/** On failure, close `connection`; a failing close replaces the failure. */
export const closeOnFailure =
  (connection: SqliteConnection) =>
  <A>(effect: Effect.Effect<A, SqliteExecutionError>) =>
    Effect.tapError(effect, () => library(() => connection.close()));

/** Open through the connector, then run the profile's engine check. */
export const openConnection = <C extends SqliteConnection, Ast>(
  profile: SqliteProfile<C, Ast>,
  target: string,
  access: "read" | "write",
): Effect.Effect<C, SqliteExecutionError> =>
  Effect.flatMap(profile.connector(target, access), (connection) =>
    profile.checkEngine
      ? profile.checkEngine(connection).pipe(Effect.as(connection), closeOnFailure(connection))
      : Effect.succeed(connection),
  );

/** `sqlite_*` objects and the history table. */
export const sqliteInternalObjects: SqliteProfile["internalObjects"] = (object, { historyName }) =>
  object.name.startsWith("sqlite_") ||
  (object.type === "table" && lowercaseAscii(object.name) === historyName);

export interface NodeSqliteConnection extends SqliteConnection {
  readonly database: DatabaseSync;
}

const nodeSqliteConnection = (database: DatabaseSync): NodeSqliteConnection => ({
  all: (sql, ...parameters) => database.prepare(sql).all(...parameters),
  close: () => database.close(),
  database,
  exec: (sql) => database.exec(sql),
  get: (sql, ...parameters) => database.prepare(sql).get(...parameters),
  inTransaction: () => database.isTransaction,
  run: (sql, ...parameters) => {
    database.prepare(sql).run(...parameters);
  },
});

/** `node:sqlite` with the authorizer and `sourceSQL` script runner of `script.ts`. */
export const nodeSqliteProfile: SqliteProfile<NodeSqliteConnection, readonly Statement[]> = {
  connector: (target, access) =>
    library(() =>
      nodeSqliteConnection(
        new DatabaseSync(
          target,
          access === "read" ? { readOnly: true, timeout: 5000 } : { timeout: 5000 },
        ),
      ),
    ),
  dialect: sqliteDialect,
  internalObjects: sqliteInternalObjects,
  runScriptBody: (connection, sql, historyName) =>
    executeScriptBody(connection.database, sql, historyName),
};
