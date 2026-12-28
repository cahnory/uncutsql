import { Effect } from "effect";

import { migrationRun } from "@uncutsql/core";
import type { DatabaseVirtualTable, MigrationSource } from "@uncutsql/core";
import { lowercaseAscii } from "@uncutsql/core/utils";
import {
  countRecordSelect,
  externalContent,
  isReadOnlyModule,
  rowCountRecord,
} from "@uncutsql/sqlite";

import { library, SqliteExecutionError } from "./error.ts";
import { withoutShadows } from "./inspection.ts";
import { invalidMigrationMessage } from "./migration-validation.ts";
import { nodeSqliteProfile, openConnection } from "./profile.ts";
import type { SqliteConnection, SqliteProfile } from "./profile.ts";

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** SQLite performs the conversion so 64-bit integers never pass through a JS number. */
const literal = (field: string) => `CASE typeof(${field})
    WHEN 'text' THEN 'CAST(X''' || hex(${field}) || ''' AS TEXT)'
    WHEN 'real' THEN CASE WHEN abs(${field}) > 1.7976931348623157e308
      THEN iif(${field} < 0, '-1e999', '1e999') ELSE printf('%!.26g', ${field}) END
    ELSE quote(${field}) END`;

/** The definition options of the FTS and spatial modules that decide how rows are copied. */
interface ModuleDefinition {
  readonly columns?: readonly { readonly name: string; readonly unindexed?: true }[];
  readonly content?: string;
  readonly languageid?: string;
  readonly locale?: true;
}

const definitionOf = (model: DatabaseVirtualTable) =>
  model.definition as unknown as ModuleDefinition;

const isFullText = ({ module }: DatabaseVirtualTable) =>
  module === "fts3" || module === "fts4" || module === "fts5";

const isContentless = (model: DatabaseVirtualTable) =>
  isFullText(model) && definitionOf(model).content === "";

/**
 * The literal of one column. An `fts5` table with `locale=1` returns the text without its locale,
 * which only the `_content` shadow table holds.
 */
const columnLiteral = (
  table: string,
  name: string,
  model: DatabaseVirtualTable | undefined,
): string => {
  const field = identifier(name);
  const definition = model && definitionOf(model);
  if (!definition?.locale || definition.content !== undefined) {
    return literal(field);
  }
  const index = definition.columns!.findIndex(
    (column) => !column.unindexed && lowercaseAscii(column.name) === lowercaseAscii(name),
  );
  if (index < 0) {
    return literal(field);
  }
  const locale = `(SELECT "l${index}" FROM ${identifier(`${table}_content`)} WHERE id = ${identifier(table)}.rowid)`;
  return `CASE WHEN ${locale} IS NULL THEN ${literal(field)}
    ELSE 'fts5_locale(' || ${literal(locale)} || ', ' || ${literal(field)} || ')' END`;
};

const dumpRows = (
  db: SqliteConnection,
  table: string,
  lines: string[],
  model?: DatabaseVirtualTable,
) => {
  const columns = db.all("SELECT name, hidden FROM pragma_table_xinfo(?)", table);
  // A hidden auxiliary column of geopoly holds data as the others do.
  const names = columns
    .filter((c) => c.hidden === 0 || model?.module === "geopoly")
    .map((c) => String(c.name));
  const languageid = model && definitionOf(model).languageid;
  if (languageid !== undefined) {
    names.push(languageid);
  }
  const quoted = identifier(table);
  const rowidTable =
    db.get("SELECT wr FROM pragma_table_list WHERE schema='main' AND name=?", table)?.wr === 0;
  // The first column of an R*Tree is its rowid.
  const rtree = model?.module === "rtree" || model?.module === "rtree_i32";
  if (rowidTable && !rtree && table !== "sqlite_sequence") {
    const rowid = ["rowid", "_rowid_", "oid"].find(
      (name) => !columns.some((c) => String(c.name).toLowerCase() === name),
    );
    if (rowid) {
      names.unshift(rowid);
    }
  }
  const fields = names.map(identifier);
  // Positional aliases keep each row's key order equal to the field order.
  const literals = names.map(
    (name, index) => `${columnLiteral(table, name, model)} AS "c${index}"`,
  );
  // A module's scan order depends on how its index was built, which a restore does not repeat.
  const order = model ? ` ORDER BY ${quoted}.${fields[0]}` : "";
  for (const row of db.all(`SELECT ${literals.join(",")} FROM ${quoted} NOT INDEXED${order}`)) {
    lines.push(
      `INSERT INTO ${quoted} (${fields.join(", ")}) VALUES (${Object.values(row).join(",")});`,
    );
  }
};

/** Whether a contentless table holds rows, read without its columns, which SQLite refuses. */
const holdsRows = (db: SqliteConnection, table: string, model: DatabaseVirtualTable) => {
  const record = rowCountRecord(model);
  return (
    db.get(
      record
        ? countRecordSelect(identifier(`${table}_${record.suffix}`), record.column, record.id)
        : `SELECT rowid FROM ${identifier(table)} LIMIT 1`,
    ) !== undefined
  );
};

/** The settings `fts5` stores in `_config` and takes back through a command of the same name. */
const fts5Settings: ReadonlySet<string> = new Set([
  "automerge",
  "crisismerge",
  "deletemerge",
  "hashsize",
  "insttoken",
  "pgsz",
  "rank",
  "secure-delete",
  "usermerge",
]);

/** The commands that write back the settings stored through earlier commands. */
const settingCommands = (db: SqliteConnection, table: string, model: DatabaseVirtualTable) => {
  const quoted = identifier(table);
  const command = `INSERT INTO ${quoted} (${quoted}`;
  const lines: string[] = [];
  if (model.module === "fts5") {
    const settings = db.all(
      `SELECT k AS "key", ${literal("k")} AS "name", ${literal("v")} AS "value" FROM ${identifier(`${table}_config`)} WHERE k <> 'version' ORDER BY k`,
    );
    for (const { key, name, value } of settings) {
      if (!fts5Settings.has(String(key))) {
        return { setting: String(key) };
      }
      lines.push(`${command}, rank) VALUES (${String(name)}, ${String(value)});`);
    }
  }
  if (model.module === "fts4") {
    const row = db.get(
      `SELECT typeof(value) AS "type", CAST(value AS TEXT) AS "value" FROM ${identifier(`${table}_stat`)} WHERE id = 2`,
    );
    if (row) {
      if (row.type !== "integer") {
        return { setting: "automerge" };
      }
      lines.push(`${command}) VALUES ('automerge=${String(row.value)}');`);
    }
  }
  return { lines };
};

const dump = <C extends SqliteConnection, Ast>(
  db: C,
  profile: SqliteProfile<C, Ast>,
  historyName: string,
) =>
  Effect.gen(function* () {
    const all = yield* library(() =>
      db
        .all(
          "SELECT type, name, sql, rootpage FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid",
        )
        .map((obj) => ({
          name: String(obj.name),
          sql: String(obj.sql),
          type: String(obj.type),
          // A virtual table is a table without a root page.
          virtual: obj.type === "table" && Number(obj.rootpage) === 0,
        })),
    );
    const external = all.filter(
      (obj) => !profile.internalObjects(obj, { historyName, objects: all }),
    );
    const { objects: included, virtualTables } = yield* withoutShadows(
      db,
      profile.dialect,
      "main",
      external,
      "Inspect schema",
    );
    const models = new Map(virtualTables.map((model) => [model.identity.name, model]));
    const tables = included.filter((obj) => obj.type === "table" && !obj.virtual);
    const virtual = included.flatMap((obj) => {
      const model = obj.virtual ? models.get(lowercaseAscii(obj.name)) : undefined;
      return model ? [{ ...obj, model }] : [];
    });
    // `'rebuild'` reads the external content, so a view that is one must exist before the rows.
    const sources = new Set(virtualTables.map((model) => externalContent(model)?.source));
    const viewSource = included.some(
      (obj) => obj.type === "view" && sources.has(lowercaseAscii(obj.name)),
    );
    const created = included.filter((obj) => obj.virtual || (viewSource && obj.type === "view"));
    const writable = virtual.filter(({ model }) => !isReadOnlyModule(model.module));
    const hasSequence = all.some((obj) => obj.name === "sqlite_sequence");

    const rows: string[] = [];
    const rebuilds: string[] = [];
    const settings: string[] = [];
    yield* library(() => {
      for (const table of tables) {
        dumpRows(db, table.name, rows);
      }
      if (hasSequence) {
        rows.push("DELETE FROM sqlite_sequence;");
        dumpRows(db, "sqlite_sequence", rows);
      }
    });
    for (const { model, name } of writable) {
      if (isContentless(model)) {
        if (yield* library(() => holdsRows(db, name, model))) {
          return yield* new SqliteExecutionError({
            message: `Cannot compact the contentless table ${JSON.stringify(name)}: the baseline cannot reproduce its rows`,
          });
        }
      } else if (externalContent(model)) {
        rebuilds.push(`INSERT INTO ${identifier(name)} (${identifier(name)}) VALUES ('rebuild');`);
      } else {
        yield* library(() => dumpRows(db, name, rows, model));
      }
      const stored = yield* library(() => settingCommands(db, name, model));
      if ("setting" in stored) {
        return yield* new SqliteExecutionError({
          message: `Cannot compact the table ${JSON.stringify(name)}: the baseline cannot write back its setting ${JSON.stringify(stored.setting)}`,
        });
      }
      settings.push(...stored.lines);
    }

    return [
      "PRAGMA foreign_keys=OFF;",
      "BEGIN;",
      // sqlite_sequence survives even when the last AUTOINCREMENT table is dropped.
      // Initialize it on the empty target before any user object names exist.
      ...(hasSequence
        ? [
            "CREATE TABLE __sequence_init (id INTEGER PRIMARY KEY AUTOINCREMENT);",
            "DROP TABLE __sequence_init;",
          ]
        : []),
      ...[...tables, ...created].map((obj) => `${obj.sql};`),
      ...rows,
      ...rebuilds,
      ...settings,
      ...included
        .filter((obj) => obj.type !== "table" && !created.includes(obj))
        .map((obj) => `${obj.sql};`),
      "COMMIT;",
      "PRAGMA foreign_keys=ON;",
      "",
    ].join("\n");
  });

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
        const sql = yield* dump(db, profile, historyName);
        yield* replay(restored, sql);
        if ((yield* dump(restored, profile, historyName)) !== sql) {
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
