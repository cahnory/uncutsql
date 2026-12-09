import { Effect } from "effect";

import { migrationRun } from "@uncutsql/core";
import type { MigrationSource } from "@uncutsql/core";

import { library, SqliteExecutionError } from "./error.ts";
import { invalidMigrationMessage } from "./migration-validation.ts";
import { nodeSqliteProfile, openConnection } from "./profile.ts";
import type { SqliteConnection, SqliteProfile } from "./profile.ts";

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

const dumpRows = (db: SqliteConnection, table: string, lines: string[]) => {
  const columns = db.all("SELECT name, hidden FROM pragma_table_xinfo(?)", table);
  const names = columns.filter((c) => c.hidden === 0).map((c) => String(c.name));
  const quoted = identifier(table);
  const rowidTable =
    db.get("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?", table)?.wr === 0;
  if (rowidTable && table !== "sqlite_sequence") {
    const rowid = ["rowid", "_rowid_", "oid"].find(
      (name) => !columns.some((c) => String(c.name).toLowerCase() === name),
    );
    if (rowid) {
      names.unshift(rowid);
    }
  }
  const fields = names.map(identifier);
  // SQLite performs the conversion so 64-bit integers never pass through a JS number.
  // Positional aliases keep each row's key order equal to the field order.
  const literals = fields.map(
    (field, index) => `CASE typeof(${field})
    WHEN 'text' THEN 'CAST(X''' || hex(${field}) || ''' AS TEXT)'
    WHEN 'real' THEN CASE WHEN abs(${field}) > 1.7976931348623157e308
      THEN iif(${field} < 0, '-1e999', '1e999') ELSE printf('%!.26g', ${field}) END
    ELSE quote(${field}) END AS "c${index}"`,
  );
  for (const row of db.all(`SELECT ${literals.join(",")} FROM ${quoted} NOT INDEXED`)) {
    lines.push(
      `INSERT INTO ${quoted} (${fields.join(", ")}) VALUES (${Object.values(row).join(",")});`,
    );
  }
};

const dump = <C extends SqliteConnection, Ast>(
  db: C,
  profile: SqliteProfile<C, Ast>,
  historyName: string,
) => {
  const lines = ["PRAGMA foreign_keys=OFF;", "BEGIN;"];
  const objects = db
    .all("SELECT type, name, sql FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid")
    .map((obj) => ({ name: String(obj.name), sql: String(obj.sql), type: String(obj.type) }));
  const included = objects.filter((obj) => !profile.internalObjects(obj, { historyName, objects }));
  const tables = included.filter((obj) => obj.type === "table");
  const hasSequence = objects.some((obj) => obj.name === "sqlite_sequence");
  if (hasSequence) {
    // sqlite_sequence survives even when the last AUTOINCREMENT table is dropped.
    // Initialize it on the empty target before any user object names exist.
    lines.push(
      "CREATE TABLE __sequence_init (id INTEGER PRIMARY KEY AUTOINCREMENT);",
      "DROP TABLE __sequence_init;",
    );
  }
  for (const table of tables) {
    lines.push(`${table.sql};`);
  }
  for (const table of tables) {
    dumpRows(db, table.name, lines);
  }
  if (hasSequence) {
    lines.push("DELETE FROM sqlite_sequence;");
    dumpRows(db, "sqlite_sequence", lines);
  }
  for (const obj of included) {
    if (obj.type !== "table") {
      lines.push(`${obj.sql};`);
    }
  }
  return [...lines, "COMMIT;", "PRAGMA foreign_keys=ON;", ""].join("\n");
};

/** Replay a prefix in memory through `profile` and dump it as one baseline up script. */
export const compactWithProfile = <C extends SqliteConnection, Ast>(
  profile: SqliteProfile<C, Ast>,
  migrations: readonly MigrationSource[],
  historyName: string,
): Effect.Effect<string, SqliteExecutionError> => {
  if (!migrationRun("up", migrations, undefined)) {
    return Effect.fail(new SqliteExecutionError({ message: invalidMigrationMessage }));
  }
  const replay = (target: C, sql: string) =>
    Effect.gen(function* () {
      yield* library(() => target.exec("PRAGMA foreign_keys=OFF; BEGIN;"));
      yield* profile.runScriptBody(target, sql, historyName);
      if (yield* library(() => target.get("PRAGMA foreign_key_check"))) {
        return yield* new SqliteExecutionError({
          message: "Foreign key violation during compaction",
        });
      }
      yield* library(() => target.exec("COMMIT"));
    });
  const scratch = <A>(use: (db: C) => Effect.Effect<A, SqliteExecutionError>) =>
    Effect.acquireUseRelease(openConnection(profile, ":memory:", "write"), use, (db) =>
      library(() => db.close()),
    );
  return scratch((db) =>
    scratch((restored) =>
      Effect.gen(function* () {
        for (const migration of migrations) {
          yield* replay(db, migration.sql);
        }
        const sql = yield* library(() => dump(db, profile, historyName));
        yield* replay(restored, sql);
        if ((yield* library(() => dump(restored, profile, historyName))) !== sql) {
          return yield* new SqliteExecutionError({
            message: "Restored baseline differs from the replayed prefix",
          });
        }
        return sql;
      }),
    ),
  );
};

export const compactSqlite = (migrations: readonly MigrationSource[], historyName: string) =>
  compactWithProfile(nodeSqliteProfile, migrations, historyName);
