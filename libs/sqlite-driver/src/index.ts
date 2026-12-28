import { statSync } from "node:fs";

import { Effect } from "effect";

import { continuesRun, decodeDatabaseSchema, migrationRun, nextMigration } from "@uncutsql/core";
import type {
  DatabaseSchema,
  ExecutionResult,
  ExecutorCapabilities,
  MigrationCheckpoint,
  MigrationExecutor,
  MigrationSource,
} from "@uncutsql/core";
import { lowercaseAscii } from "@uncutsql/core/utils";

import { compactWithProfile } from "./compact.ts";
import { labelled, library, SqliteExecutionError } from "./error.ts";
import { readSchema, withoutShadows } from "./inspection.ts";
import { invalidMigrationMessage } from "./migration-validation.ts";
import { closeOnFailure, nodeSqliteProfile, openConnection } from "./profile.ts";
import type { SqliteConnection, SqliteProfile } from "./profile.ts";

export { nodeSqliteProfile, sqliteInternalObjects } from "./profile.ts";
export type {
  NodeSqliteConnection,
  SchemaObject,
  SqliteConnection,
  SqliteProfile,
  SqliteProfileDialect,
  SqliteRow,
  SqliteValue,
} from "./profile.ts";

export { SqliteExecutionError } from "./error.ts";
export { splitScript } from "./split.ts";
export type { ScriptStatement, ScriptToken } from "./split.ts";

const historyName = "__uncutsql_migrations";
const historyTable = `main."${historyName}"`;
const historyDdl = `CREATE TABLE ${historyTable} (id INTEGER PRIMARY KEY, sha256 TEXT NOT NULL, dialect TEXT NOT NULL, format_version INTEGER NOT NULL, database_json TEXT NOT NULL, applied_at TEXT NOT NULL)`;
const native = <A>(label: string, operation: () => A) => library(operation).pipe(labelled(label));

/**
 * The migration protocol over a connection profile (ADR 0017 Decision 5): history, checkpoint,
 * verification, rollback, adopt, extract and compact, with the library, script runner, dialect,
 * internal objects and engine check supplied by `profile`.
 */
export const sqliteExecutor = <C extends SqliteConnection, Ast>(
  profile: SqliteProfile<C, Ast>,
): Required<ExecutorCapabilities<SqliteExecutionError>> => {
  const { dialect } = profile;
  const open = (label: string, target: string, access: "read" | "write") =>
    openConnection(profile, target, access).pipe(labelled(label));
  const close = (label: string) => (database: C) => native(label, () => database.close());

  /**
   * The objects of a schema without the internal ones and the shadow tables. Ordinary tables come
   * before virtual tables (see `withoutShadows`).
   */
  const listObjects = (database: C, schemaName: "main" | "temp") =>
    Effect.gen(function* () {
      const label = `Inspect ${schemaName === "main" ? "" : "temporary "}schema`;
      const objects = yield* native(label, () => {
        // A virtual table is a table without a root page; they are kept in creation order.
        const all = database
          .all(
            `SELECT type, name, tbl_name, sql, rootpage FROM ${schemaName}.sqlite_schema ORDER BY CASE type WHEN 'table' THEN iif(rootpage = 0, 1, 0) WHEN 'view' THEN 2 WHEN 'index' THEN 3 ELSE 4 END, iif(type = 'table' AND rootpage = 0, rowid, 0), name`,
          )
          .map((row) => ({
            name: String(row.name),
            sql: row.sql,
            tbl_name: row.tbl_name,
            type: String(row.type),
            virtual: row.type === "table" && Number(row.rootpage) === 0,
          }));
        return all.filter(
          (object) => !profile.internalObjects(object, { historyName, objects: all }),
        );
      });
      return (yield* withoutShadows(database, dialect, schemaName, objects, label)).objects;
    });

  const inspectDatabase = (database: C) =>
    Effect.gen(function* () {
      const objects = yield* listObjects(database, "main");
      const unsupported = objects.find(
        (object) =>
          object.type !== "table" &&
          object.type !== "index" &&
          object.type !== "view" &&
          object.type !== "trigger",
      );
      if (unsupported) {
        return yield* Effect.fail(
          new SqliteExecutionError({
            message: `Unsupported live schema object ${unsupported.type} ${JSON.stringify(unsupported.name)}`,
          }),
        );
      }
      const temporary = yield* listObjects(database, "temp");
      if (temporary.length) {
        return yield* Effect.fail(
          new SqliteExecutionError({ message: "Migration left temporary schema objects behind" }),
        );
      }
      return yield* readSchema(dialect, objects);
    });

  const readHistory = (database: C, down: boolean, initialize = true) =>
    Effect.gen(function* () {
      const object = yield* native("Inspect applied history", () =>
        database.get(
          "SELECT type FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE",
          historyName,
        ),
      );
      const empty: DatabaseSchema = { tables: [] };
      if (!object && !initialize) {
        return { lastId: 0, previous: empty, sha256: null, snapshot: empty };
      }
      if (!object) {
        yield* native("Initialize applied history", () => database.exec(historyDdl));
      } else if (object.type !== "table") {
        return yield* Effect.fail(
          new SqliteExecutionError({ message: "The reserved applied-history name is not a table" }),
        );
      }
      const columns = yield* native("Validate applied-history table", () =>
        database.all(`PRAGMA main.table_xinfo("${historyName}")`),
      );
      const names = ["id", "sha256", "dialect", "format_version", "database_json", "applied_at"];
      if (
        columns.length !== names.length ||
        columns.some(
          (column, index) =>
            column.name !== names[index] ||
            column.pk !== (index === 0 ? 1 : 0) ||
            column.notnull !== (index === 0 ? 0 : 1) ||
            column.hidden !== 0 ||
            column.dflt_value !== null ||
            column.type !== (index === 0 || index === 3 ? "INTEGER" : "TEXT"),
        )
      ) {
        return yield* Effect.fail(
          new SqliteExecutionError({ message: "Unrecognized applied-history table format" }),
        );
      }
      const rows = yield* native("Read applied history", () =>
        database
          .all(
            `SELECT id, sha256, dialect, format_version, database_json FROM ${historyTable} ORDER BY id DESC LIMIT ${down ? 2 : 1}`,
          )
          .toReversed(),
      );
      if (
        rows.some(
          (row, index) =>
            typeof row.id !== "number" ||
            !Number.isSafeInteger(row.id) ||
            row.id < 1 ||
            (down && index === 0 && rows.length === 1 && row.id !== 1) ||
            (index > 0 && rows[index - 1]?.id !== row.id - 1) ||
            typeof row.sha256 !== "string" ||
            !/^[0-9a-f]{64}$/.test(row.sha256) ||
            row.dialect !== dialect.name ||
            row.format_version !== 1,
        )
      ) {
        return yield* Effect.fail(
          new SqliteExecutionError({
            message:
              "Applied migration history is not a matching prefix of the supplied files (ID, checksum, dialect or version mismatch)",
          }),
        );
      }
      let snapshot = empty;
      let previous = snapshot;
      for (const row of rows) {
        const json = row.database_json;
        if (typeof json !== "string") {
          return yield* new SqliteExecutionError({
            message: "Decode applied schema snapshot: Expected snapshot JSON",
          });
        }
        const value: unknown = yield* native("Decode applied schema snapshot", () =>
          JSON.parse(json),
        );
        const decoded = yield* decodeDatabaseSchema(value).pipe(
          Effect.mapError((error) => new SqliteExecutionError({ message: error.message })),
        );
        previous = snapshot;
        snapshot = decoded;
      }
      const tip = rows.at(-1);
      return {
        lastId: Number(tip?.id ?? 0),
        previous,
        sha256: tip ? String(tip.sha256) : null,
        snapshot,
      };
    });

  const checkpoint: MigrationExecutor<SqliteExecutionError>["checkpoint"] = (target) =>
    Effect.gen(function* () {
      const exists = yield* native(
        "Inspect database file",
        () => statSync(target, { throwIfNoEntry: false }) !== undefined,
      );
      if (!exists) {
        return { id: 0, sha256: null };
      }
      return yield* Effect.acquireUseRelease(
        open("Open SQLite checkpoint", target, "read"),
        (database) =>
          readHistory(database, false, false).pipe(
            Effect.map((history) => ({ id: history.lastId, sha256: history.sha256 })),
          ),
        close("Close SQLite checkpoint"),
      );
    });

  const recordMigration = (database: C, migration: MigrationSource, snapshot: DatabaseSchema) => {
    database.run(
      `INSERT INTO ${historyTable} (id, sha256, dialect, format_version, database_json, applied_at) VALUES (?, ?, ?, 1, ?, ?)`,
      migration.id,
      migration.baselineCheckpoint ?? migration.sha256,
      dialect.name,
      JSON.stringify(snapshot),
      new Date().toISOString(),
    );
  };

  const runMigrations = <V extends Error, RV>(
    direction: "up" | "down",
    target: string,
    migrations: readonly MigrationSource[],
    desired: DatabaseSchema,
    verifySchema: (
      actual: DatabaseSchema,
      expected: DatabaseSchema,
      stage: "applied" | "desired",
    ) => Effect.Effect<void, V, RV>,
    start?: MigrationCheckpoint,
  ): Effect.Effect<ExecutionResult, SqliteExecutionError | V, RV> =>
    Effect.gen(function* () {
      if (
        target === ":memory:" ||
        [
          ...desired.tables,
          ...(desired.virtualTables ?? []),
          ...(desired.views ?? []),
          ...(desired.triggers ?? []),
        ].some(
          (table) =>
            table.identity.catalog !== "main" ||
            table.identity.schema !== undefined ||
            table.identity.name === historyName,
        )
      ) {
        return yield* Effect.fail(
          new SqliteExecutionError({
            message:
              "This executor requires a file-backed main database and reserves __uncutsql_migrations",
          }),
        );
      }
      const down = direction === "down";
      const run = migrationRun(direction, migrations, start);
      if (!run) {
        return yield* Effect.fail(new SqliteExecutionError({ message: invalidMigrationMessage }));
      }
      const { lastId } = run;
      const appliedIds: number[] = [];
      let currentId: number | undefined;
      return yield* Effect.acquireUseRelease(
        Effect.flatMap(openConnection(profile, target, "write"), (database) =>
          library(
            () => database.get("SELECT file FROM pragma_database_list WHERE name = 'main'")?.file,
          ).pipe(
            Effect.flatMap((file) =>
              file
                ? Effect.succeed(database)
                : Effect.fail(
                    new SqliteExecutionError({ message: "A persistent database file is required" }),
                  ),
            ),
            closeOnFailure(database),
          ),
        ).pipe(labelled("Open SQLite database")),
        (database) =>
          Effect.gen(function* () {
            while (true) {
              currentId = undefined;
              const result = yield* Effect.acquireUseRelease(
                native("Begin migration transaction", () => {
                  database.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE;");
                }),
                () =>
                  Effect.gen(function* () {
                    const history = yield* readHistory(database, down);
                    if (
                      !continuesRun(run, migrations, start, {
                        id: history.lastId,
                        sha256: history.sha256,
                      })
                    ) {
                      return yield* Effect.fail(
                        new SqliteExecutionError({
                          message:
                            "Database checkpoint is not a matching prefix of the supplied migrations",
                        }),
                      );
                    }
                    const actual = yield* inspectDatabase(database);
                    if (
                      history.lastId === 0 &&
                      (actual.tables.length || actual.views?.length || actual.virtualTables?.length)
                    ) {
                      return yield* Effect.fail(
                        new SqliteExecutionError({
                          message:
                            "Refusing to adopt a nonempty database without applied migration history. Use adopt <database> <migration-number> to verify and initialize its history.",
                        }),
                      );
                    }
                    yield* verifySchema(actual, history.snapshot, "applied");
                    const next = nextMigration(run, migrations, history.lastId);
                    if (!next) {
                      if (!down) {
                        yield* verifySchema(actual, desired, "desired");
                      }
                      yield* native("Commit history verification", () => database.exec("COMMIT"));
                      return { done: true, id: history.lastId };
                    }
                    currentId = next.id;
                    let sql = next.sql;
                    if (down) {
                      if (!("sql" in next.down)) {
                        return yield* Effect.fail(
                          new SqliteExecutionError({
                            message: `Cannot roll back migration ${next.id}. ${next.down.reason}`,
                          }),
                        );
                      }
                      sql = next.down.sql;
                    }
                    yield* profile
                      .runScriptBody(database, sql, historyName)
                      .pipe(labelled(`Execute migration ${next.id}`));
                    const violations = yield* native("Check foreign keys", () =>
                      database.all("PRAGMA main.foreign_key_check"),
                    );
                    if (violations.length) {
                      return yield* Effect.fail(
                        new SqliteExecutionError({
                          message: "Migration produced foreign-key violations",
                        }),
                      );
                    }
                    const updated = yield* inspectDatabase(database);
                    if (down) {
                      yield* verifySchema(updated, history.previous, "applied");
                      yield* native("Record rolled back migration", () => {
                        database.run(`DELETE FROM ${historyTable} WHERE id = ?`, next.id);
                        database.exec("COMMIT");
                      });
                      return { done: true, id: next.id - 1, rolledBackId: next.id };
                    }
                    if (next.id === lastId) {
                      yield* verifySchema(updated, desired, "desired");
                    }
                    yield* native("Record applied migration", () => {
                      recordMigration(database, next, updated);
                      database.exec("COMMIT");
                    });
                    appliedIds.push(next.id);
                    return { done: false, id: next.id };
                  }),
                () =>
                  native("Clean up migration transaction", () => {
                    if (database.inTransaction()) {
                      database.exec("ROLLBACK");
                    }
                    database.exec("PRAGMA foreign_keys=ON");
                  }),
              );
              if (result.done) {
                return {
                  appliedIds,
                  lastAppliedId: result.id,
                  ...(result.rolledBackId === undefined
                    ? {}
                    : { rolledBackId: result.rolledBackId }),
                };
              }
            }
          }),
        close("Close SQLite database"),
      ).pipe(
        Effect.mapError(
          (error) =>
            new SqliteExecutionError({
              message: `${error.message}${appliedIds.length ? `; migrations ${appliedIds.join(", ")} were committed before this failure` : ""}`,
              ...(currentId === undefined ? {} : { migrationId: currentId }),
              appliedIds: [...appliedIds],
            }),
        ),
      );
    });

  const extract: NonNullable<MigrationExecutor<SqliteExecutionError>["extract"]> = (target) =>
    Effect.acquireUseRelease(
      open("Open existing SQLite database", target, "read"),
      (db) =>
        Effect.gen(function* () {
          yield* native("Begin schema inspection", () => db.exec("BEGIN"));
          yield* readHistory(db, false, false);
          yield* inspectDatabase(db);
          const groups = new Map<string, { name: string; statements: string[] }>();
          for (const object of yield* listObjects(db, "main")) {
            const owner = String(object.tbl_name);
            const key = lowercaseAscii(owner);
            const group = groups.get(key) ?? { name: owner, statements: [] };
            group.statements.push(String(object.sql) + ";\n");
            groups.set(key, group);
          }
          const parts = Array.from(groups.values(), ({ name, statements }) => ({
            name,
            sql: statements.join(""),
          }));
          return { omitted: [], parts };
        }),
      close("Close SQLite database"),
    );

  const adopt: NonNullable<MigrationExecutor<SqliteExecutionError>["adopt"]> = (
    target,
    prefix,
    verify,
    desired,
  ) =>
    Effect.acquireUseRelease(
      open("Open migration replay", ":memory:", "write"),
      (scratch) =>
        Effect.gen(function* () {
          if (!migrationRun("up", prefix, undefined)) {
            return yield* Effect.fail(
              new SqliteExecutionError({ message: invalidMigrationMessage }),
            );
          }
          const snapshots: { migration: MigrationSource; schema: DatabaseSchema }[] = [];
          for (const migration of prefix) {
            yield* Effect.gen(function* () {
              yield* library(() => scratch.exec("PRAGMA foreign_keys=OFF; BEGIN"));
              yield* profile.runScriptBody(scratch, migration.sql, historyName);
              if (yield* library(() => scratch.get("PRAGMA foreign_key_check"))) {
                return yield* new SqliteExecutionError({
                  message: "Foreign-key violation in replayed migration",
                });
              }
              yield* library(() => scratch.exec("COMMIT"));
            }).pipe(labelled(`Replay migration ${migration.id}`));
            snapshots.push({ migration, schema: yield* inspectDatabase(scratch) });
          }
          const tip = snapshots.at(-1);
          if (!tip) {
            return yield* Effect.fail(
              new SqliteExecutionError({ message: "Expected a migration prefix" }),
            );
          }
          if (desired) {
            yield* verify(tip.schema, desired);
          }
          yield* Effect.acquireUseRelease(
            Effect.gen(function* () {
              if (!(yield* library(() => statSync(target).isFile()))) {
                return yield* new SqliteExecutionError({
                  message: "Expected an existing database file",
                });
              }
              return yield* openConnection(profile, target, "write");
            }).pipe(labelled("Open existing SQLite database")),
            (db) =>
              Effect.gen(function* () {
                yield* Effect.gen(function* () {
                  yield* library(() => db.exec("BEGIN IMMEDIATE"));
                  if (
                    yield* library(() =>
                      db.get(
                        "SELECT 1 FROM main.sqlite_schema WHERE name = ? COLLATE NOCASE",
                        historyName,
                      ),
                    )
                  ) {
                    return yield* new SqliteExecutionError({
                      message: "Database already contains migration history or a reserved object",
                    });
                  }
                }).pipe(labelled("Begin adoption"));
                yield* verify(yield* inspectDatabase(db), tip.schema);
                yield* native("Initialize migration history", () => {
                  db.exec(historyDdl);
                  for (const { migration, schema } of snapshots) {
                    recordMigration(db, migration, schema);
                  }
                  db.exec("COMMIT");
                });
              }),
            close("Close SQLite database"),
          );
        }),
      close("Close migration replay"),
    );

  const apply: MigrationExecutor<SqliteExecutionError>["apply"] = (
    target,
    migrations,
    desired,
    verifySchema,
    checkpoint,
  ) => runMigrations("up", target, migrations, desired, verifySchema, checkpoint);
  const rollback: MigrationExecutor<SqliteExecutionError>["apply"] = (
    target,
    migrations,
    desired,
    verifySchema,
    checkpoint,
  ) => runMigrations("down", target, migrations, desired, verifySchema, checkpoint);

  return {
    adopt,
    apply,
    checkpoint,
    compact: (migrations) =>
      compactWithProfile(profile, migrations, historyName).pipe(
        labelled("Compact SQLite migrations"),
      ),
    dialect: dialect.name,
    extract,
    rollback,
  };
};

const nodeSqliteExecutor = sqliteExecutor(nodeSqliteProfile);

export const executor: MigrationExecutor<SqliteExecutionError> = nodeSqliteExecutor;

export const applyMigrations: MigrationExecutor<SqliteExecutionError>["apply"] =
  nodeSqliteExecutor.apply;

export const rollbackMigration: MigrationExecutor<SqliteExecutionError>["apply"] =
  nodeSqliteExecutor.rollback;
