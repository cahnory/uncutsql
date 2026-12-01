import { Effect } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import { SchemaDiffError, schemaValueEqual, tableKey, validateDatabase } from "@uncutsql/core";
import type {
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DiffDiagnostic,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import type { CreateSchema } from "./codecs/create-schema.ts";
import type { CreateTable } from "./codecs/create-table/types.ts";
import type { Statement } from "./codecs/schema.ts";
import { schema } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import {
  defaultNamespace,
  namespaceModel,
  relationIdentity,
  relationLabel,
  reservedNamespaces,
} from "./model/identity.ts";
import { foldKey } from "./model/names.ts";
import { namespaceStatement } from "./model/namespaces.ts";
import { tableModel, tableSyntax } from "./model/tables.ts";

type Side = DiffDiagnostic["side"];

/**
 * Maps a DuckDB schema document to the shared model (ADR 0013 Decisions 5 and 6). A schema is a
 * namespace and the `schema` of its tables; `namespaces` holds `main` (marked
 * `duckdb:predefined`) and one entry per `CREATE SCHEMA`, and unqualified names resolve to
 * `main`. Identities, column keys and constraint columns are ASCII-folded keys, and `name` fields
 * keep the declared spelling, so a reference differing only by case resolves to the declaration.
 *
 * Statements are read in order, as DuckDB executes them: a table follows the `CREATE SCHEMA` of
 * its schema and the tables its foreign keys reference, and `IF NOT EXISTS` on an existing object
 * adds nothing. It fails with a `SchemaDiffError` listing every diagnostic.
 */
export const toDatabaseSchema = (
  statements: readonly Statement[],
  side: Side = "after",
): Effect.Effect<DatabaseSchema, SchemaDiffError> =>
  Effect.suspend(() => {
    const diagnostics: DiffDiagnostic[] = [];
    const report = (table: TableIdentity, code: string, message: string, column?: string) => {
      diagnostics.push({ code, message, side, table, ...(column === undefined ? {} : { column }) });
    };
    const namespaces = new Map<string, DatabaseNamespace>([
      [defaultNamespace, namespaceModel(defaultNamespace)],
    ]);
    // Tables and views share one name space per schema (P14); views join with their slice.
    const relations = new Map<string, DatabaseTable>();

    const createSchema = (statement: CreateSchema) => {
      const key = foldKey(statement.name);
      const identity = { name: key };
      if (reservedNamespaces.includes(key)) {
        report(
          identity,
          "PredefinedNamespace",
          key === defaultNamespace
            ? `Schema ${statement.name}: main is predefined; remove the statement`
            : `Schema ${statement.name} is a DuckDB internal schema (${reservedNamespaces.slice(1).join(", ")}) and cannot be declared`,
        );
        return;
      }
      const existing = namespaces.get(key);
      if (existing === undefined) {
        namespaces.set(key, namespaceModel(statement.name));
      } else if (!statement.ifNotExists) {
        report(
          identity,
          "DuplicateNamespace",
          existing.name === statement.name
            ? `Schema ${statement.name} is created twice`
            : `Schema ${statement.name} repeats schema ${existing.name}: DuckDB compares names case-insensitively`,
        );
      }
    };

    const createTable = (statement: CreateTable) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const namespace = namespaces.get(identity.schema!);
      const label = relationLabel(
        namespace?.name ?? statement.schema ?? defaultNamespace,
        statement.name,
      );
      const local = (code: string, message: string, column?: string) =>
        report(identity, code, message, column);
      if (namespace === undefined) {
        local(
          "UndeclaredNamespace",
          `Table ${label} is in schema ${statement.schema}, which no earlier CREATE SCHEMA declares`,
        );
      }
      const table = tableModel(statement, identity, label, (key) => relations.get(key), local);
      const key = tableKey(identity);
      const existing = relations.get(key);
      if (existing === undefined) {
        relations.set(key, table);
      } else if (
        !statement.ifNotExists ||
        !schemaValueEqual(existing as unknown as SchemaValue, table as unknown as SchemaValue)
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        local(
          statement.ifNotExists ? "IgnoredIfNotExists" : "DuplicateRelation",
          statement.ifNotExists
            ? `CREATE TABLE IF NOT EXISTS ${label} differs from the existing table ${existing.name} and would be skipped`
            : `Table ${label} repeats table ${existing.name} of its schema: DuckDB compares names case-insensitively`,
        );
      }
    };

    for (const statement of statements) {
      switch (statement._tag) {
        case "CreateSchema":
          createSchema(statement);
          break;
        case "CreateTable":
          createTable(statement);
          break;
      }
    }
    const result: DatabaseSchema = {
      namespaces: [...namespaces.values()],
      tables: [...relations.values()],
    };
    // Undeclared namespaces and duplicate columns are reported above, in statement order.
    diagnostics.push(
      ...validateDatabase(result, side).filter(
        (item) => item.code !== "UndeclaredNamespace" && item.code !== "DuplicateColumn",
      ),
    );
    return diagnostics.length
      ? Effect.fail(new SchemaDiffError({ diagnostics }))
      : Effect.succeed(result);
  });

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/** Whether two models are equal, namespaces as a set and tables in order. */
const sameModel = (model: DatabaseSchema, restored: DatabaseSchema): boolean => {
  const before = model.namespaces ?? [];
  const after = restored.namespaces ?? [];
  return (
    before.length === after.length &&
    before.every((namespace) =>
      after.some((other) =>
        schemaValueEqual(namespace as unknown as SchemaValue, other as unknown as SchemaValue),
      ),
    ) &&
    schemaValueEqual(
      model.tables as unknown as SchemaValue,
      restored.tables as unknown as SchemaValue,
    )
  );
};

const schemaDocument = document(schema, trivia);

/**
 * Writes a model back as DuckDB statements, including a JSON-restored one: `CREATE SCHEMA` for
 * every namespace but `main`, then every table with a qualified name, its columns in order with
 * canonical upper-case types, then its constraints in order, each foreign key qualified with its
 * table's schema. A primary-key column's `NOT NULL` is implied, not written. Values the subset
 * cannot write (catalogs, a missing or misplaced predefined mark, unknown options, constraint
 * kinds or data types, keys that are not folded names, undeclared namespaces or tables, indexes,
 * views and triggers) fail with `EncodeError`, as does any model that does not read back as
 * itself; an invalid model fails with the `SchemaDiffError` of `validateDatabase`.
 */
export const fromDatabaseSchema = (
  model: DatabaseSchema,
): Effect.Effect<readonly Statement[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    if (!Array.isArray(model.namespaces)) {
      return yield* refuse("A DuckDB database model declares its namespaces");
    }
    if (!Array.isArray(model.tables)) {
      return yield* refuse("Database model contains malformed tables");
    }
    if (model.views?.length) {
      return yield* refuse(
        "Database model contains views, which the DuckDB model does not support yet",
      );
    }
    if (model.triggers?.length) {
      return yield* refuse(
        "Database model contains triggers, which the DuckDB subset does not support",
      );
    }
    const schemas = (yield* Effect.forEach(model.namespaces, namespaceStatement)).flat();
    const names = new Map(model.namespaces.map((item) => [item.identity.name, item.name]));
    if (!names.has(defaultNamespace)) {
      return yield* refuse(
        `A DuckDB database model declares the predefined ${defaultNamespace} namespace`,
      );
    }
    const tables = new Map(
      model.tables.flatMap((table) => {
        try {
          return [[tableKey(table.identity), table] as const];
        } catch {
          return [];
        }
      }),
    );
    const created = yield* Effect.forEach(model.tables, (table) =>
      tableSyntax(table, { namespace: (key) => names.get(key), table: (key) => tables.get(key) }),
    );
    const diagnostics = validateDatabase(model, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    const statements: readonly Statement[] = [...schemas, ...created];
    // Encoding and reparsing validate the asserted ASTs; the model of the result must be the
    // input, so no value is dropped or normalized silently.
    const text = yield* schemaDocument
      .encode(statements)
      .pipe(
        Effect.catchDefect(() =>
          refuse("Invalid DuckDB constraint, expression or name in database model"),
        ),
      );
    const decoded = yield* schemaDocument
      .decode(text)
      .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
    const restored = yield* toDatabaseSchema(decoded).pipe(
      Effect.mapError((error) => new EncodeError({ message: error.message })),
    );
    if (!sameModel(model, restored)) {
      return yield* refuse(
        "Database model contains values that DuckDB does not represent as given",
      );
    }
    return decoded;
  });
