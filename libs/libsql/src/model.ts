// The libSQL model and lowering (ADR 0017 Decision 4): SQLite's, profiled with the libSQL grammar
// and `RANDOM ROWID`, then libSQL's diagnostics.
import { Effect } from "effect";

import { SchemaDiffError } from "@uncutsql/core";
import { sqliteLowering, sqliteModel, sqliteModelProfile } from "@uncutsql/sqlite";
import type { SqliteLowering, SqliteModel } from "@uncutsql/sqlite";

import { libsqlDiagnostics } from "./diagnostics.ts";
import { grammar } from "./grammar.ts";
import type { LibsqlTableOption } from "./grammar.ts";

/** SQLite's model with the libSQL grammar, and `RANDOM ROWID` as `sqlite:RANDOM ROWID`. */
const sqlite = sqliteModel({
  grammar,
  tableOptions: { ...sqliteModelProfile.tableOptions, "RANDOM ROWID": "sqlite:RANDOM ROWID" },
});

/** The libSQL model: SQLite's profiled model, whose `toDatabaseSchema` then applies libSQL's rules. */
export const model: SqliteModel<LibsqlTableOption> = {
  fromDatabaseSchema: sqlite.fromDatabaseSchema,
  toDatabaseSchema: (statements, side = "after") =>
    Effect.flatMap(sqlite.toDatabaseSchema(statements, side), (database) => {
      const diagnostics = libsqlDiagnostics(statements, side);
      return diagnostics.length
        ? Effect.fail(new SchemaDiffError({ diagnostics }))
        : Effect.succeed(database);
    }),
};

export const { fromDatabaseSchema, toDatabaseSchema } = model;

/** SQLite's lowering with the libSQL model and grammar; every script field keeps its default. */
const lowering: SqliteLowering = sqliteLowering({ grammar, model });

export const { encodeMigration, lowerMigration } = lowering;
