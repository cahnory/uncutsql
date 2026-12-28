// What inspection and compaction share: the model of `sqlite_schema` texts and the shadow tables.
import { Effect } from "effect";

import { lowercaseAscii } from "@uncutsql/core/utils";
import { createdShadowTables } from "@uncutsql/sqlite";

import { labelled, library, SqliteExecutionError } from "./error.ts";
import type { SqliteConnection, SqliteProfileDialect } from "./profile.ts";

/** The model of the `sqlite_schema` texts, read in the order given. */
export const readSchema = <Ast>(
  dialect: SqliteProfileDialect<Ast>,
  objects: readonly { readonly sql: unknown }[],
) =>
  dialect.parse(objects.map((object) => String(object.sql)).join(";\n")).pipe(
    Effect.mapError(
      (error) =>
        new SqliteExecutionError({ message: `Unsupported live schema syntax: ${error.message}` }),
    ),
    Effect.flatMap((ast) =>
      dialect
        .toDatabaseSchema(ast)
        .pipe(Effect.mapError((error) => new SqliteExecutionError({ message: error.message }))),
    ),
  );

/**
 * The objects of one schema without the shadow tables (ADR 0077 Decision 11.2), and the models of
 * its virtual tables. Without a virtual table, nothing is read. Ordinary tables are read before
 * virtual tables: replay refuses a table that takes a reserved name after the virtual table, while
 * a user table may hold a reserved name that the module does not create.
 */
export const withoutShadows = <
  Ast,
  O extends {
    readonly name: string;
    readonly sql: unknown;
    readonly type: string;
    readonly virtual: boolean;
  },
>(
  database: SqliteConnection,
  dialect: SqliteProfileDialect<Ast>,
  schemaName: "main" | "temp",
  objects: readonly O[],
  label: string,
) =>
  Effect.gen(function* () {
    if (!objects.some((object) => object.virtual)) {
      return { objects, virtualTables: [] };
    }
    // SQLite calls a table `shadow` by its name, also a user's table that the module did not
    // create; the dialect tells which ones it did.
    const listed = yield* library(() =>
      database.all(
        "SELECT name FROM pragma_table_list WHERE schema = ? AND type = 'shadow'",
        schemaName,
      ),
    ).pipe(labelled(label));
    const shadows = new Set(listed.map((row) => String(row.name)));
    const tables = objects.filter((object) => object.type === "table" && !shadows.has(object.name));
    const { virtualTables = [] } = yield* readSchema(
      dialect,
      tables.toSorted((left, right) => Number(left.virtual) - Number(right.virtual)),
    );
    const created = new Set(
      virtualTables.flatMap((table) => createdShadowTables(table).map((item) => item.name)),
    );
    return {
      objects: objects.filter(
        (object) => !(shadows.has(object.name) && created.has(lowercaseAscii(object.name))),
      ),
      virtualTables,
    };
  });
