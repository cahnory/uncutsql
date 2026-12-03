import { Effect, Result } from "effect";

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
import type {
  Constraint,
  DatabaseSchema,
  DatabaseTable,
  DatabaseTrigger,
  DatabaseView,
  DiffDiagnostic,
} from "@uncutsql/core";

import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateTrigger } from "./codecs/create-trigger.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { Expression } from "./codecs/expression/types.ts";
import type { TableDefinition } from "./codecs/table-definition.ts";
import type { TableOption } from "./codecs/table-options.ts";
import type { CreateTable, CreateTableStatement } from "./create-table.ts";
import { statementLocation } from "./documents.ts";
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

const tableModel = (
  table: CreateTable,
  tableOptions: OptionKeys,
  indexes: readonly CreateIndex[] = [],
): DatabaseTable => {
  const identity = tableIdentity(table);
  return {
    identity: { catalog: identity.schema, name: identity.name },
    name: table.name,
    ...(indexes.length
      ? {
          indexes: indexes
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
        .filter(([option]) => (table.options as readonly string[] | undefined)?.includes(option))
        .map(([, key]) => [key, true]),
    ),
  };
};

const viewModel = (view: CreateView): DatabaseView => ({
  identity: { catalog: tableIdentity(view).schema, name: foldIdentifier(view.name) },
  name: view.name,
  ...(view.columns ? { columns: view.columns } : {}),
  query: semanticValue(view.query),
});

const temporaryDiagnostics = (
  statement: CreateTable | CreateView,
  side: DiffDiagnostic["side"],
): DiffDiagnostic[] => {
  const id = tableIdentity(statement);
  return statement.temporary && id.schema !== "temp"
    ? [
        {
          code: "InvalidTemporarySchema",
          message: `TEMP declaration ${JSON.stringify([id.schema, id.name])} must use the temp schema`,
          side,
          table: { catalog: id.schema, name: id.name },
        },
      ]
    : [];
};

/** A name as a statement writes it. */
const written = (schema: string | undefined, name: string) =>
  schema === undefined ? name : `${schema}.${name}`;

/** An object that a failed statement names; without a schema it stands for any schema. */
interface FailedName {
  readonly kind: "relation" | "trigger";
  readonly name: string;
  readonly schema?: string;
}

interface TableEntry {
  readonly indexes: CreateIndex[];
  /** Without its indexes, which later statements add. */
  readonly model: DatabaseTable;
  readonly statement: CreateTable;
}

/**
 * The structure as statements build it, one at a time in source order (ADR 0036 Decision 3). A
 * statement applies whole, or returns its diagnostics and changes nothing.
 */
const structureBuilder = (tableOptions: OptionKeys, side: DiffDiagnostic["side"]) => {
  const tables = new Map<string, TableEntry>();
  const views = new Map<string, DatabaseView>();
  const triggers = new Map<string, DatabaseTrigger>();
  /** The tables, views and indexes by the name they take in their schema. */
  const relationNames = new Map<string, "an index" | "a table" | "a view">();
  const failed: FailedName[] = [];
  const key = (schema: string, name: string) => JSON.stringify([schema, name]);

  const isFailed = ({ kind, name, schema }: FailedName) =>
    failed.some(
      (item) =>
        item.kind === kind &&
        item.name === name &&
        (item.schema === undefined || schema === undefined || item.schema === schema),
    );
  /** The diagnostics to report: none on an object that an earlier failed statement names. */
  const refuse = (names: readonly FailedName[], diagnostics: readonly DiffDiagnostic[]) => {
    const silent = names.some(isFailed);
    failed.push(...names);
    return silent ? [] : diagnostics;
  };
  const taken = (
    verb: string,
    target: string,
    kind: "an index" | "a table" | "a view",
    table: DiffDiagnostic["table"],
  ): DiffDiagnostic => ({
    code: "RelationNameCollision",
    message: `${verb} ${target}: the name is taken by ${kind}`,
    side,
    table,
  });

  const createTable = (statement: CreateTable): readonly DiffDiagnostic[] => {
    const model = tableModel(statement, tableOptions);
    const id = tableIdentity(statement);
    const identity = key(id.schema, id.name);
    const existing = tables.get(identity);
    const diagnostics = [
      ...validateDatabase({ tables: existing ? [existing.model, model] : [model] }, side),
      ...temporaryDiagnostics(statement, side),
    ];
    const kind = relationNames.get(identity);
    if (kind !== undefined && kind !== "a table") {
      diagnostics.push(
        taken("CREATE TABLE", written(statement.schema, statement.name), kind, model.identity),
      );
    }
    if (diagnostics.length) {
      return refuse([{ kind: "relation", name: id.name, schema: id.schema }], diagnostics);
    }
    tables.set(identity, { indexes: [], model, statement });
    relationNames.set(identity, "a table");
    return [];
  };

  const createView = (statement: CreateView): readonly DiffDiagnostic[] => {
    const model = viewModel(statement);
    const id = tableIdentity(statement);
    const identity = key(id.schema, id.name);
    const existing = views.get(identity);
    const diagnostics = [
      ...validateDatabase({ tables: [], views: existing ? [existing, model] : [model] }, side),
      ...temporaryDiagnostics(statement, side),
    ];
    const kind = relationNames.get(identity);
    if (kind !== undefined && kind !== "a view") {
      diagnostics.push(
        taken("CREATE VIEW", written(statement.schema, statement.name), kind, model.identity),
      );
    }
    if (diagnostics.length) {
      return refuse([{ kind: "relation", name: id.name, schema: id.schema }], diagnostics);
    }
    views.set(identity, model);
    relationNames.set(identity, "a view");
    return [];
  };

  const createIndex = (index: CreateIndex): readonly DiffDiagnostic[] => {
    const name = foldIdentifier(index.name);
    const tableName = foldIdentifier(index.table);
    const schema = index.schema === undefined ? undefined : foldIdentifier(index.schema);
    const own: FailedName = { kind: "relation", name, ...(schema === undefined ? {} : { schema }) };
    const named = (entries: Iterable<TableEntry | DatabaseView>) =>
      [...entries].filter((entry) => {
        const { identity } = "model" in entry ? entry.model : entry;
        return identity.name === tableName && (schema === undefined || identity.catalog === schema);
      });
    let candidates = named(tables.values()) as TableEntry[];
    if (schema === undefined) {
      const preferred =
        candidates.find((entry) => entry.model.identity.catalog === "temp") ??
        candidates.find((entry) => entry.model.identity.catalog === "main");
      if (preferred) {
        candidates = [preferred];
      }
    }
    const requested = { catalog: index.schema ?? "main", name: index.table };
    const target = written(index.schema, index.name);
    if (candidates.length === 0) {
      const view = named(views.values()).length > 0;
      const unresolved: FailedName = {
        kind: "relation",
        name: tableName,
        ...(schema === undefined ? {} : { schema }),
      };
      const silent = isFailed(unresolved);
      const reported = refuse(
        [own],
        [
          {
            code: view ? "WrongObjectKind" : "UndeclaredTable",
            message: `CREATE INDEX ${target}: ${
              view
                ? `${index.table} is a view, not a table`
                : `table ${written(index.schema, index.table)} is not declared by an earlier statement`
            }`,
            side,
            table: requested,
          },
        ],
      );
      failed.push(unresolved);
      return silent ? [] : reported;
    }
    if (candidates.length > 1) {
      return refuse(
        [own],
        [
          {
            code: "IndexTableResolution",
            message: `Index ${index.name} requires an unambiguous declared table; qualify the index schema if needed`,
            side,
            table: requested,
          },
        ],
      );
    }
    const entry = candidates[0]!;
    const catalog = entry.model.identity.catalog!;
    const table = { catalog, name: entry.model.name };
    const identity = key(catalog, name);
    const diagnostics: DiffDiagnostic[] = [
      ...validateDatabase({ tables: [{ ...entry.model, indexes: [indexModel(index)] }] }, side),
    ];
    const kind = relationNames.get(identity);
    if (kind === "a view") {
      diagnostics.push(taken("CREATE INDEX", target, kind, table));
    } else if (kind !== undefined) {
      diagnostics.push({
        code: "DuplicateIndex",
        message: `Index ${index.name} conflicts with another table or index in its schema`,
        side,
        table,
      });
    }
    if (/^sqlite_/i.test(index.name)) {
      diagnostics.push({
        code: "ReservedIndexName",
        message: "Standalone index names cannot use SQLite's reserved sqlite_ prefix",
        side,
        table,
      });
    }
    if (diagnostics.length) {
      return refuse([{ kind: "relation", name, schema: catalog }], diagnostics);
    }
    entry.indexes.push(index);
    relationNames.set(identity, "an index");
    return [];
  };

  const relations = (): DatabaseSchema => ({
    ...(views.size ? { views: [...views.values()] } : {}),
    tables: Array.from(tables.values(), ({ indexes, model, statement }) =>
      indexes.length ? tableModel(statement, tableOptions, indexes) : model,
    ),
  });

  const createTrigger = (trigger: CreateTrigger) =>
    Effect.gen(function* () {
      const name = foldIdentifier(trigger.name);
      const schema = trigger.schema === undefined ? undefined : foldIdentifier(trigger.schema);
      const targetName = foldIdentifier(trigger.target.name);
      const targetSchema =
        trigger.target.schema === undefined ? undefined : foldIdentifier(trigger.target.schema);
      const own: FailedName = {
        kind: "trigger",
        name,
        ...(schema === undefined ? {} : { schema }),
      };
      const current: DatabaseSchema = {
        tables: Array.from(tables.values(), (entry) => entry.model),
        views: [...views.values()],
      };
      const result = yield* Effect.result(triggerModel(trigger, current));
      if (Result.isFailure(result)) {
        const declared = [...current.tables, ...current.views!].some(
          ({ identity }) =>
            identity.name === targetName &&
            (targetSchema === undefined || identity.catalog === targetSchema),
        );
        const requested = {
          catalog: trigger.target.schema ?? trigger.schema ?? "main",
          name: trigger.target.name,
        };
        if (declared) {
          return refuse(
            [own],
            [{ code: "InvalidTrigger", message: result.failure.message, side, table: requested }],
          );
        }
        const view = trigger.timing === "INSTEAD OF";
        const unresolved: FailedName = {
          kind: "relation",
          name: targetName,
          ...(targetSchema === undefined ? {} : { schema: targetSchema }),
        };
        const silent = isFailed(unresolved);
        const reported = refuse(
          [own],
          [
            {
              code: view ? "UndeclaredView" : "UndeclaredTable",
              message: `CREATE TRIGGER ${written(trigger.schema, trigger.name)}: ${
                view ? "view" : "table"
              } ${written(trigger.target.schema, trigger.target.name)} is not declared by an earlier statement`,
              side,
              table: requested,
            },
          ],
        );
        failed.push(unresolved);
        return silent ? [] : reported;
      }
      const model = result.success;
      const identity = key(model.identity.catalog, model.identity.name);
      const existing = triggers.get(identity);
      const diagnostics = validateDatabase(
        { ...current, triggers: existing ? [existing, model] : [model] },
        side,
      );
      // `current` holds the target, so only the trigger's own checks can fail.
      if (diagnostics.length) {
        return refuse([{ kind: "trigger", name, schema: model.identity.catalog }], diagnostics);
      }
      triggers.set(identity, model);
      return [];
    });

  /** The diagnostics of a statement that cannot apply; `[]` when it applied or has no effect. */
  const apply = (statement: Statement): Effect.Effect<readonly DiffDiagnostic[], never, never> => {
    switch (statement._tag) {
      case "CreateTable": {
        return Effect.sync(() => createTable(statement));
      }
      case "CreateTableAs": {
        const catalog = statement.schema ?? (statement.temporary ? "temp" : "main");
        return Effect.sync(() =>
          refuse(
            [{ kind: "relation", ...tableIdentity(statement) }],
            [
              {
                code: "UnsupportedSchemaStatement",
                message:
                  "CREATE TABLE AS queries require SQLite evaluation to determine columns and populate data; use an explicit table definition for declarative schema comparison",
                side,
                table: { catalog, name: statement.name },
              },
            ],
          ),
        );
      }
      case "CreateIndex": {
        return Effect.sync(() => createIndex(statement));
      }
      case "CreateView": {
        return Effect.sync(() => createView(statement));
      }
      case "CreateTrigger": {
        return createTrigger(statement);
      }
      // Session and transaction statements have no structural effect.
      case "Begin":
      case "Commit":
      case "PragmaForeignKeys": {
        return Effect.succeed([]);
      }
    }
  };

  const database = (): DatabaseSchema =>
    triggers.size ? { ...relations(), triggers: [...triggers.values()] } : relations();

  return { apply, database };
};

/** SQLite resolves identifiers, placement and vendor options; core receives normalized keys. */
const toDatabaseSchemaOf = (
  codecs: ProfileCodecs,
  tableOptions: OptionKeys,
  statements: readonly Statement[],
  side: DiffDiagnostic["side"] = "after",
): Effect.Effect<DatabaseSchema, SchemaDiffError | EncodeError> =>
  Effect.gen(function* () {
    const structure = structureBuilder(tableOptions, side);
    const diagnostics: DiffDiagnostic[] = [];
    let failures = 0;
    for (const [index, statement] of statements.entries()) {
      const found = yield* structure.apply(statement);
      for (const diagnostic of found) {
        diagnostics.push({ ...diagnostic, ...statementLocation(statements, index) });
      }
      failures += found.length;
    }
    if (failures) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    const database = structure.database();
    yield* Effect.forEach(
      statements.filter((statement) => statement._tag === "CreateTable"),
      codecs.createTable.encode,
      { discard: true },
    );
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
