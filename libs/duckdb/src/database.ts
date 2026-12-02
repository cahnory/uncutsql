import { Effect } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import {
  commentObjects,
  enumObjects,
  extensionObjects,
  externalObjects,
  functionLabel,
  SchemaDiffError,
  schemaValueEqual,
  tableKey,
  validateDatabase,
} from "@uncutsql/core";
import type {
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseTable,
  DatabaseView,
  DiffDiagnostic,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateSchema } from "./codecs/create-schema.ts";
import type { CreateTable } from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { Statement } from "./codecs/schema.ts";
import { schema } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import { expressionModel, sequenceCalls, sequenceMessage } from "./model/constraints.ts";
import {
  defaultNamespace,
  namespaceModel,
  relationIdentity,
  relationLabel,
  reservedNamespaces,
} from "./model/identity.ts";
import { indexModel, indexSyntax, termColumns } from "./model/indexes.ts";
import { foldKey } from "./model/names.ts";
import { namespaceStatement } from "./model/namespaces.ts";
import { columnNames, tableModel, tableSyntax } from "./model/tables.ts";
import {
  candidateIdentities,
  queryRelations,
  viewModel,
  viewsInDependencyOrder,
  viewSyntax,
} from "./model/views.ts";

type Side = DiffDiagnostic["side"];

/** A table without the indexes later statements added, as its `CREATE TABLE` declares it. */
const withoutIndexes = ({ indexes: _indexes, ...table }: DatabaseTable): DatabaseTable => table;

/**
 * Maps a DuckDB schema document to the shared model (ADR 0013 Decisions 5 and 6). A schema is a
 * namespace and the `schema` of its tables; `namespaces` holds `main` (marked
 * `duckdb:predefined`) and one entry per `CREATE SCHEMA`, and unqualified names resolve to
 * `main`. Identities, column keys and constraint columns are ASCII-folded keys, and `name` fields
 * keep the declared spelling, so a reference differing only by case resolves to the declaration.
 *
 * `CREATE INDEX` adds a `DatabaseIndex` to its table, which lives in the table's schema; index
 * names are unique per schema (P14), and `UNIQUE` constraints are not indexes. `CREATE VIEW` adds
 * a `DatabaseView` whose `query` is the semantic value of its query; views share the table name
 * space of their schema (P14).
 *
 * Statements are read in order, as DuckDB executes them: a table follows the `CREATE SCHEMA` of
 * its schema and the tables its foreign keys reference, an index follows its table, a view
 * follows the tables and views it reads (an unqualified one in the view's schema, then in
 * `main`), and `IF NOT EXISTS` on an existing object adds nothing. It fails with a
 * `SchemaDiffError` listing every diagnostic.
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
    // Tables and views share one name space per schema (P14).
    const relations = new Map<string, DatabaseTable>();
    const views = new Map<string, DatabaseView>();
    // Index names per schema key, by folded name: the declared spelling (P14).
    const indexNames = new Map<string, Map<string, string>>();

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
      const view = views.get(key);
      if (view !== undefined) {
        local(
          "DuplicateRelation",
          `Table ${label} has the name of view ${view.name} of its schema: tables and views share a name space`,
        );
      } else if (existing === undefined) {
        relations.set(key, table);
      } else if (
        !statement.ifNotExists ||
        !schemaValueEqual(
          withoutIndexes(existing) as unknown as SchemaValue,
          table as unknown as SchemaValue,
        )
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

    const createIndex = (statement: CreateIndex) => {
      const identity = relationIdentity(statement.schema, statement.table);
      const schema = identity.schema!;
      const label = relationLabel(
        namespaces.get(schema)?.name ?? statement.schema ?? defaultNamespace,
        statement.table,
      );
      const local = (code: string, message: string, column?: string) =>
        report(identity, code, message, column);
      const what = `Index ${statement.name} on ${label}`;
      const table = relations.get(tableKey(identity));
      if (table === undefined) {
        local(
          "UnknownTable",
          views.has(tableKey(identity))
            ? `${what}: ${label} is a view, which takes no index`
            : `${what}: no earlier CREATE TABLE declares the table`,
        );
        return;
      }
      const index = indexModel(statement);
      for (const term of statement.terms) {
        if ("expression" in term) {
          for (const name of sequenceCalls(expressionModel(term.expression))) {
            local("SequenceNotSupported", sequenceMessage(`A term of ${what}`, name));
          }
        }
      }
      const columns = columnNames(table);
      for (const column of termColumns(index)) {
        if (columns(column) === undefined) {
          local(
            "UnknownColumn",
            `${what} names column ${column}, which the table does not declare`,
          );
        }
      }
      const names = indexNames.get(schema) ?? new Map<string, string>();
      indexNames.set(schema, names);
      const existing = names.get(index.key);
      if (existing !== undefined) {
        local(
          "DuplicateIndex",
          existing === statement.name
            ? `${what}: index ${statement.name} already exists in its schema`
            : `${what} repeats index ${existing} of its schema: DuckDB compares names case-insensitively`,
        );
        return;
      }
      names.set(index.key, statement.name);
      relations.set(tableKey(identity), { ...table, indexes: [...(table.indexes ?? []), index] });
    };

    const createView = (statement: CreateView) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const schema = identity.schema!;
      const namespace = namespaces.get(schema);
      const label = relationLabel(
        namespace?.name ?? statement.schema ?? defaultNamespace,
        statement.name,
      );
      const local = (code: string, message: string) => report(identity, code, message);
      if (namespace === undefined) {
        local(
          "UndeclaredNamespace",
          `View ${label} is in schema ${statement.schema}, which no earlier CREATE SCHEMA declares`,
        );
      }
      for (const target of queryRelations(statement.query)) {
        const found = candidateIdentities(target, schema).some((candidate) => {
          const key = tableKey(candidate);
          return relations.has(key) || views.has(key);
        });
        if (!found) {
          const written =
            target.schema === undefined ? target.table : `${target.schema}.${target.table}`;
          local(
            "UnknownTable",
            `View ${label} reads ${written}, which no earlier CREATE TABLE or CREATE VIEW declares`,
          );
        }
      }
      const model = viewModel(statement, identity);
      for (const name of sequenceCalls(model.query)) {
        local("SequenceNotSupported", sequenceMessage(`View ${label}`, name));
      }
      const key = tableKey(identity);
      const existing = relations.get(key) ?? views.get(key);
      if (existing !== undefined) {
        local(
          "DuplicateRelation",
          existing.name === statement.name
            ? `View ${label} has the name of a table or view of its schema`
            : `View ${label} repeats ${existing.name} of its schema: DuckDB compares names case-insensitively`,
        );
        return;
      }
      views.set(key, model);
    };

    for (const statement of statements) {
      switch (statement._tag) {
        case "CreateIndex":
          createIndex(statement);
          break;
        case "CreateSchema":
          createSchema(statement);
          break;
        case "CreateTable":
          createTable(statement);
          break;
        case "CreateView":
          createView(statement);
          break;
      }
    }
    const result: DatabaseSchema = {
      namespaces: [...namespaces.values()],
      tables: [...relations.values()],
      ...(views.size ? { views: [...views.values()] } : {}),
    };
    // Undeclared namespaces, duplicate columns and duplicate indexes are reported above, in
    // statement order.
    diagnostics.push(
      ...validateDatabase(result, side).filter(
        (item) =>
          item.code !== "UndeclaredNamespace" &&
          item.code !== "DuplicateColumn" &&
          item.code !== "DuplicateIndex",
      ),
    );
    return diagnostics.length
      ? Effect.fail(new SchemaDiffError({ diagnostics }))
      : Effect.succeed(result);
  });

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

/**
 * Whether two models are equal, namespaces as a set, tables in order and views by identity, since
 * they are written in dependency order.
 */
const sameModel = (model: DatabaseSchema, restored: DatabaseSchema): boolean => {
  const before = model.namespaces ?? [];
  const after = restored.namespaces ?? [];
  const viewsOf = (schema: DatabaseSchema) =>
    (schema.views ?? [])
      // ADR 0020: an absent view options map and `{}` are the same value.
      .map(({ options, ...view }) => [tableKey(view.identity), view] as const)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) as unknown as SchemaValue;
  return (
    schemaValueEqual(viewsOf(model), viewsOf(restored)) &&
    before.length === after.length &&
    before.every((namespace) =>
      after.some((other) =>
        schemaValueEqual(namespace as unknown as SchemaValue, other as unknown as SchemaValue),
      ),
    ) &&
    schemaValueEqual(model.tables.map(comparable), restored.tables.map(comparable))
  );
};

// ADR 0020: an absent index options map and `{}` are the same value.
const comparable = (table: DatabaseTable): SchemaValue =>
  (table.indexes === undefined
    ? table
    : {
        ...table,
        indexes: table.indexes.map(({ options, ...index }) =>
          options === undefined || Object.keys(options).length === 0
            ? index
            : { ...index, options },
        ),
      }) as unknown as SchemaValue;

const schemaDocument = document(schema, trivia);

/**
 * Writes a model back as DuckDB statements, including a JSON-restored one: `CREATE SCHEMA` for
 * every namespace but `main`, then every table with a qualified name, its columns in order with
 * canonical upper-case types, then its constraints in order, each foreign key qualified with its
 * table's schema. A primary-key column's `NOT NULL` is implied, not written. Then every index,
 * table by table, with its table's qualified name; expression terms are parenthesized. Then every
 * view with a qualified name, in dependency order. Values the subset cannot write (catalogs, a
 * missing or misplaced predefined mark, unknown options, constraint kinds, index terms or data
 * types, keys that are not folded names, undeclared namespaces or tables, partial indexes, view
 * cycles and triggers) fail with `EncodeError`, as does any model that does not read back as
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
    if (model.views !== undefined && !Array.isArray(model.views)) {
      return yield* refuse("Database model contains malformed views");
    }
    // ADR 0022: sequences are refused by name, never written without them.
    if (model.sequences?.length) {
      return yield* refuse(
        model.sequences
          .map(
            (item) =>
              `Sequence ${[item.identity.catalog, item.identity.schema, item.identity.name]
                .filter((part) => part !== undefined)
                .join(".")} cannot be written: the DuckDB subset has no sequences yet`,
          )
          .join("; "),
      );
    }
    // ADR 0023: functions are refused by name, never written without them.
    if (model.functions?.length) {
      return yield* refuse(
        model.functions
          .map(
            (item) =>
              `Function ${functionLabel(item)} cannot be written: the DuckDB subset has no functions yet`,
          )
          .join("; "),
      );
    }
    // ADR 0028: enum types are refused by name; inline `ENUM` columns are data types.
    const enums = enumObjects(model);
    if (enums.length) {
      return yield* refuse(
        enums
          .map(
            (item) =>
              `UnsupportedEnum: ${item.label} cannot be written: the DuckDB subset has no enum types yet`,
          )
          .join("; "),
      );
    }
    // ADR 0029: comments are refused by name, never written without them.
    const comments = commentObjects([model]);
    if (comments.length) {
      return yield* refuse(
        comments
          .map(
            (item) => `UnsupportedComment: ${item.label}: comments are not supported in DuckDB yet`,
          )
          .join("; "),
      );
    }
    // ADR 0026: extensions are refused by name, never written without them.
    const extensions = extensionObjects(model);
    if (extensions.length) {
      return yield* refuse(
        extensions
          .map(
            (item) =>
              `Extension ${item.name} cannot be written: the DuckDB subset has no extensions yet`,
          )
          .join("; "),
      );
    }
    // ADR 0024: externals are refused by name, never written without them.
    const externals = externalObjects(model);
    if (externals.length) {
      return yield* refuse(
        externals
          .map(
            (item) =>
              `${item.label} cannot be written: the DuckDB subset has no external objects yet`,
          )
          .join("; "),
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
    // Every table is checked by tableSyntax, so its schema is declared.
    const indexes = yield* Effect.forEach(model.tables, (table) =>
      indexSyntax(table, names.get(table.identity.schema!)!, columnNames(table)),
    );
    const views = yield* viewsInDependencyOrder(
      yield* Effect.forEach(model.views ?? [], (view) => viewSyntax(view, (key) => names.get(key))),
    );
    const diagnostics = validateDatabase(model, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    const statements: readonly Statement[] = [...schemas, ...created, ...indexes.flat(), ...views];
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
