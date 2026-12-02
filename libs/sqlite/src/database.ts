import { Effect } from "effect";

import { EncodeError } from "@uncutsql/codec";
import {
  commentObjects,
  enumObjects,
  extensionObjects,
  externalObjects,
  functionLabel,
  SchemaDiffError,
  validateDatabase,
} from "@uncutsql/core";
import type { Constraint, DatabaseSchema, DiffDiagnostic } from "@uncutsql/core";

import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateTrigger } from "./codecs/create-trigger.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type { TableDefinition } from "./codecs/table-definition.ts";
import type { TableOption } from "./codecs/table-options.ts";
import type { CreateTable, CreateTableStatement } from "./create-table.ts";
import { grammar as defaultGrammar } from "./grammar.ts";
import { indexesFromDatabaseSchema, indexModel } from "./indexes.ts";
import { codecsOf } from "./profile-codecs.ts";
import type { ProfileCodecs, SqliteProfileGrammar } from "./profile-codecs.ts";
import { foldIdentifier, tableIdentity } from "./schema-identity.ts";
import { semanticValue, syntaxValue } from "./schema-value.ts";
import type { Statement } from "./schema.ts";
import { triggerModel, triggersFromDatabaseSchema } from "./triggers.ts";
import { viewsFromDatabaseSchema } from "./views.ts";

/**
 * The fields of `sqliteModel` (ADR 0017 Decision 4). `tableOptions` maps each option word of
 * the grammar to its key in the model's table options; every word must be mapped.
 */
export interface SqliteModelProfile<Option extends string = TableOption> {
  readonly grammar: SqliteProfileGrammar<Option>;
  readonly tableOptions: { readonly [Word in Option]: string };
}

/** The schema statements of a model whose grammar has the option words `Option`. */
export type SqliteModelStatement<Option extends string = TableOption> = Statement<
  CreateTableStatement<TableDefinition, Expression, Option>
>;

/** The statements that `fromDatabaseSchema` returns: tables, indexes, views, then triggers. */
export type SqliteModelObject<Option extends string = TableOption> =
  | CreateTable<TableDefinition, Option>
  | CreateIndex
  | CreateView
  | CreateTrigger;

/** A model: the database model of statements, and back (ADR 0017 Decision 4). */
export interface SqliteModel<Option extends string = TableOption> {
  /** Materializes a supported model, including a JSON-restored baseline, as statements. */
  readonly fromDatabaseSchema: (
    database: DatabaseSchema,
  ) => Effect.Effect<SqliteModelObject<Option>[], SchemaDiffError | EncodeError>;
  /** Resolves identifiers, placement and vendor options; core receives normalized keys. */
  readonly toDatabaseSchema: (
    statements: readonly SqliteModelStatement<Option>[],
    side?: DiffDiagnostic["side"],
  ) => Effect.Effect<DatabaseSchema, SchemaDiffError | EncodeError>;
}

/** Option words by model key, of a complete profile. */
type OptionKeys = Readonly<Record<string, string>>;

/** Structural semantic values, not source text or a parser AST. */
const constraint = (value: { readonly _tag: string }): Constraint => ({
  kind: value._tag,
  properties: Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => key !== "_tag" && item !== undefined)
      .map(([key, item]) => [key, semanticValue(item)]),
  ),
});

/** SQLite resolves identifiers, placement and vendor options; core receives normalized keys. */
const toDatabaseSchemaOf = (
  codecs: ProfileCodecs,
  tableOptions: OptionKeys,
  statements: readonly Statement[],
  side: DiffDiagnostic["side"] = "after",
): Effect.Effect<DatabaseSchema, SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    const unsupported = statements.filter((statement) => statement._tag === "CreateTableAs");
    if (unsupported.length) {
      return yield* Effect.fail(
        new SchemaDiffError({
          diagnostics: unsupported.map((statement) => ({
            code: "UnsupportedSchemaStatement",
            message:
              "CREATE TABLE AS queries require SQLite evaluation to determine columns and populate data; use an explicit table definition for declarative schema comparison",
            side,
            table: {
              catalog: statement.schema ?? (statement.temporary ? "temp" : "main"),
              name: statement.name,
            },
          })),
        }),
      );
    }
    const tables = statements.filter((statement) => statement._tag === "CreateTable");
    const views = statements.filter((statement) => statement._tag === "CreateView");
    const indexGroups = new Map<string, CreateIndex[]>();
    const indexDiagnostics: DiffDiagnostic[] = [];
    const objectNames = new Set(tables.map((table) => JSON.stringify(tableIdentity(table))));
    for (const index of statements.filter((statement) => statement._tag === "CreateIndex")) {
      let candidates = tables.filter(
        (table) =>
          foldIdentifier(table.name) === foldIdentifier(index.table) &&
          (index.schema === undefined ||
            tableIdentity(table).schema === foldIdentifier(index.schema)),
      );
      if (index.schema === undefined) {
        const preferred =
          candidates.find((table) => tableIdentity(table).schema === "temp") ??
          candidates.find((table) => tableIdentity(table).schema === "main");
        if (preferred) {
          candidates = [preferred];
        }
      }
      if (candidates.length !== 1) {
        indexDiagnostics.push({
          code: "IndexTableResolution",
          message: `Index ${index.name} requires an unambiguous declared table; qualify the index schema if needed`,
          side,
          table: { catalog: index.schema ?? "main", name: index.table },
        });
        continue;
      }
      const table = candidates[0]!;
      const objectKey = JSON.stringify({
        name: foldIdentifier(index.name),
        schema: tableIdentity(table).schema,
      });
      if (objectNames.has(objectKey)) {
        indexDiagnostics.push({
          code: "DuplicateIndex",
          message: `Index ${index.name} conflicts with another table or index in its schema`,
          side,
          table: { catalog: tableIdentity(table).schema, name: table.name },
        });
      }
      objectNames.add(objectKey);
      const key = JSON.stringify(tableIdentity(table));
      indexGroups.set(key, [...(indexGroups.get(key) ?? []), index]);
      if (/^sqlite_/i.test(index.name)) {
        indexDiagnostics.push({
          code: "ReservedIndexName",
          message: "Standalone index names cannot use SQLite's reserved sqlite_ prefix",
          side,
          table: { catalog: tableIdentity(table).schema, name: table.name },
        });
      }
    }
    const relations: DatabaseSchema = {
      ...(views.length
        ? {
            views: views.map((view) => ({
              identity: { catalog: tableIdentity(view).schema, name: foldIdentifier(view.name) },
              name: view.name,
              ...(view.columns ? { columns: view.columns } : {}),
              query: semanticValue(view.query),
            })),
          }
        : {}),
      tables: tables.map((table) => {
        const identity = tableIdentity(table);
        return {
          identity: { catalog: identity.schema, name: identity.name },
          name: table.name,
          ...((indexGroups.get(JSON.stringify(identity))?.length ?? 0)
            ? {
                indexes: indexGroups
                  .get(JSON.stringify(identity))!
                  .map(indexModel)
                  .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
              }
            : {}),
          columns: table.columns.map((column) => ({
            constraints: column.constraints.map(constraint),
            dataType: column.typeName ?? null,
            key: foldIdentifier(column.name),
            name: column.name,
          })),
          constraints: table.tableConstraints.map(constraint),
          options: Object.fromEntries(
            Object.entries(tableOptions)
              .filter(([option]) =>
                (table.options as readonly string[] | undefined)?.includes(option),
              )
              .map(([, key]) => [key, true]),
          ),
        };
      }),
    };
    const triggers = yield* Effect.forEach(
      statements.filter((s) => s._tag === "CreateTrigger"),
      (trigger) => triggerModel(trigger, relations),
    );
    const database = triggers.length ? { ...relations, triggers } : relations;
    const diagnostics = [...indexDiagnostics, ...validateDatabase(database, side)];
    for (const table of [...tables, ...views]) {
      const id = tableIdentity(table);
      if (table.temporary && id.schema !== "temp") {
        diagnostics.push({
          code: "InvalidTemporarySchema",
          message: `TEMP declaration ${JSON.stringify([id.schema, id.name])} must use the temp schema`,
          side,
          table: { catalog: id.schema, name: id.name },
        });
      }
    }
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    yield* Effect.forEach(tables, codecs.createTable.encode, { discard: true });
    yield* Effect.forEach(
      statements.filter((statement) => statement._tag === "CreateIndex"),
      codecs.createIndex.encode,
      { discard: true },
    );
    yield* viewsFromDatabaseSchema(database, codecs.createView);
    yield* triggersFromDatabaseSchema(database, codecs.createTrigger);
    return database;
  });

const syntaxConstraint = (value: Constraint) => ({
  _tag: value.kind,
  ...Object.fromEntries(
    Object.entries(value.properties).map(([key, item]) => [key, syntaxValue(item)]),
  ),
});

/** Materialize SQLite-supported semantic models, including a JSON-restored baseline. */
const tablesFromDatabaseSchema = (
  codecs: ProfileCodecs,
  tableOptions: OptionKeys,
  database: DatabaseSchema,
): Effect.Effect<readonly CreateTable[], SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    const keys = Object.values(tableOptions);
    if (database.namespaces?.length) {
      return yield* Effect.fail(
        new EncodeError({ message: "Database model declares namespaces unsupported by SQLite" }),
      );
    }
    const diagnostics = validateDatabase(database, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    return yield* Effect.forEach(database.tables, (table) =>
      Effect.gen(function* () {
        if (
          table.identity.catalog === undefined ||
          table.identity.schema !== undefined ||
          table.identity.name !== foldIdentifier(table.name) ||
          table.columns.some((column) => column.key !== foldIdentifier(column.name)) ||
          Object.entries(table.options).some(
            ([key, value]) => !keys.includes(key) || value !== true,
          ) ||
          table.columns.some(
            (column) => column.dataType !== null && typeof column.dataType !== "string",
          )
        ) {
          return yield* Effect.fail(
            new EncodeError({
              message:
                "Database model contains identity, type or option values unsupported by SQLite",
            }),
          );
        }
        // The shared model is extensible, so asserting a native AST is confined to this
        // adapter boundary. Encoding and reparsing validate it before returning any AST.
        const ast = {
          _tag: "CreateTable",
          columns: table.columns.map((column) => ({
            constraints: column.constraints.map(syntaxConstraint),
            name: column.name,
            typeName: column.dataType === null ? undefined : column.dataType,
          })),
          ifNotExists: false,
          name: table.name,
          schema: table.identity.catalog,
          tableConstraints: table.constraints.map(syntaxConstraint),
          temporary: false,
          ...(Object.keys(table.options).length
            ? {
                options: Object.entries(tableOptions)
                  .filter(([, key]) => table.options[key])
                  .map(([option]) => option),
              }
            : {}),
        } as unknown as CreateTable;
        const encoded = yield* codecs.createTable.encode(ast).pipe(
          Effect.catchDefect(() =>
            Effect.fail(
              new EncodeError({
                message: "Invalid SQLite constraint or expression in database model",
              }),
            ),
          ),
        );
        return yield* codecs.createTable
          .decode(encoded)
          .pipe(Effect.mapError((error) => new EncodeError({ message: error.message })));
      }),
    );
  });

const fromDatabaseSchemaOf = (
  codecs: ProfileCodecs,
  tableOptions: OptionKeys,
  database: DatabaseSchema,
): Effect.Effect<SqliteModelObject[], SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    // ADR 0022: a model with sequences is refused by name, never written without them.
    if (database.sequences?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.sequences
            .map(
              (item) =>
                `Sequence ${[item.identity.catalog, item.identity.schema, item.identity.name]
                  .filter((part) => part !== undefined)
                  .join(".")} cannot be written: SQLite has no sequences`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0023: functions are refused by name, never written without them.
    if (database.functions?.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: database.functions
            .map(
              (item) =>
                `Function ${functionLabel(item)} cannot be written: SQLite has no stored functions`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0028: enums are refused by name, never written without them.
    const enums = enumObjects(database);
    if (enums.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: enums
            .map(
              (item) =>
                `UnsupportedEnum: ${item.label} cannot be written: the SQLite subset has no enum types yet`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0029: comments are refused by name, never written without them.
    const comments = commentObjects([database]);
    if (comments.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: comments
            .map(
              (item) =>
                `UnsupportedComment: ${item.label}: comments are not supported in SQLite yet`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0026: extensions are refused by name, never written without them.
    const extensions = extensionObjects(database);
    if (extensions.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: extensions
            .map(
              (item) =>
                `Extension ${item.name} cannot be written: the SQLite subset has no extensions yet`,
            )
            .join("; "),
        }),
      );
    }
    // ADR 0024: externals are refused by name, never written without them.
    const externals = externalObjects(database);
    if (externals.length) {
      return yield* Effect.fail(
        new EncodeError({
          message: externals
            .map(
              (item) =>
                `${item.label} cannot be written: the SQLite subset has no external objects yet`,
            )
            .join("; "),
        }),
      );
    }
    const tables = yield* tablesFromDatabaseSchema(codecs, tableOptions, database);
    const indexes = yield* indexesFromDatabaseSchema(database, codecs.createIndex);
    return [
      ...tables,
      ...indexes,
      ...(yield* viewsFromDatabaseSchema(database, codecs.createView)),
      ...(yield* triggersFromDatabaseSchema(database, codecs.createTrigger)),
    ];
  });

/** The default fields: the default grammar, with `STRICT` and `WITHOUT ROWID` as `sqlite:` keys. */
export const sqliteModelProfile: SqliteModelProfile = {
  grammar: defaultGrammar,
  tableOptions: { STRICT: "sqlite:STRICT", "WITHOUT ROWID": "sqlite:WITHOUT ROWID" },
};

/**
 * The model of a profile: each field given replaces the default of `sqliteModelProfile`. A grammar
 * with other option words passes `tableOptions` for all of them. Throws a `TypeError` for an
 * option word of the grammar without a key, and for a key given twice.
 */
export function sqliteModel(profile?: Partial<SqliteModelProfile>): SqliteModel;
export function sqliteModel<Option extends string>(
  profile: SqliteModelProfile<Option>,
): SqliteModel<Option>;
export function sqliteModel(
  profile: {
    readonly grammar?: object;
    readonly tableOptions?: OptionKeys;
  } = {},
): unknown {
  // Option words are opaque strings at run time: the grammar is read as the default one's type.
  const grammar = (profile.grammar ?? sqliteModelProfile.grammar) as SqliteProfileGrammar;
  const tableOptions: OptionKeys = {
    ...(profile.tableOptions ?? sqliteModelProfile.tableOptions),
  };
  const missing = grammar.tableOptions.filter((option) => tableOptions[option] === undefined);
  if (missing.length) {
    throw new TypeError(`SQLite model tableOptions has no key for ${missing.join(", ")}`);
  }
  const keys = Object.values(tableOptions);
  if (new Set(keys).size !== keys.length) {
    throw new TypeError("SQLite model tableOptions maps two option words to one key");
  }
  const codecs = codecsOf(grammar);
  const model: SqliteModel<string> = {
    fromDatabaseSchema: (database) => fromDatabaseSchemaOf(codecs, tableOptions, database),
    toDatabaseSchema: (statements, side) =>
      toDatabaseSchemaOf(codecs, tableOptions, statements as readonly Statement[], side),
  };
  return model;
}

const defaultModel = sqliteModel();

/** Resolves identifiers, placement and vendor options with the default model. */
export const toDatabaseSchema: SqliteModel["toDatabaseSchema"] = defaultModel.toDatabaseSchema;

/** Materializes a model with the default model, including a JSON-restored baseline. */
export const fromDatabaseSchema: SqliteModel["fromDatabaseSchema"] =
  defaultModel.fromDatabaseSchema;
