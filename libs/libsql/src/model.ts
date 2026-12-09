// The libSQL model and lowering (ADR 0017 Decision 4): SQLite's, profiled with the libSQL grammar,
// `RANDOM ROWID` and libSQL's rules.
import { sqliteLowering, sqliteModel, sqliteModelProfile } from "@uncutsql/sqlite";
import type { SqliteLowering, SqliteModel } from "@uncutsql/sqlite";

import { libsqlDiagnostics } from "./diagnostics.ts";
import { grammar } from "./grammar.ts";
import type { LibsqlTableOption } from "./grammar.ts";

/**
 * The libSQL model: SQLite's with the libSQL grammar, `RANDOM ROWID` as `sqlite:RANDOM ROWID`,
 * and libSQL's rules on each statement.
 */
export const model: SqliteModel<LibsqlTableOption> = sqliteModel({
  grammar,
  statementRule: libsqlDiagnostics,
  tableOptions: { ...sqliteModelProfile.tableOptions, "RANDOM ROWID": "sqlite:RANDOM ROWID" },
});

export const { fromDatabaseSchema, toDatabaseSchema, toDataFlow } = model;

/** SQLite's lowering with the libSQL model and grammar; every script field keeps its default. */
const lowering: SqliteLowering = sqliteLowering({ grammar, model });

export const { encodeMigration, lowerMigration } = lowering;
