import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import { SchemaDiffError, schemaValueEqual, tableKey, validateDatabase } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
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
import type {
  ColumnConstraint,
  ColumnDefinition,
  CreateTable,
  TableConstraint,
} from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { Statement } from "./codecs/schema.ts";
import { schema } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import {
  collateKind,
  columnConstraintModel,
  columnConstraintSyntax,
  constraintNames,
  tableConstraintModel,
  tableConstraintSyntax,
} from "./model/constraints.ts";
import { fromDataType, toDataType } from "./model/data-type.ts";
import {
  defaultNamespace,
  maxNameBytes,
  namespaceModel,
  nameTooLong,
  predefinedNamespaces,
  predefinedOption,
  relationIdentity,
  reservedNamespaceName,
} from "./model/identity.ts";
import { indexModel, indexSyntax } from "./model/indexes.ts";
import { viewModel, viewSyntax } from "./model/views.ts";

type Side = DiffDiagnostic["side"];

/** The model of a table, with the diagnostics of its names and types. */
const tableModel = (
  statement: CreateTable,
  identity: TableIdentity,
  report: (code: string, message: string, column?: string) => void,
): DatabaseTable => {
  const names = (owner: string, items: readonly string[], column?: string) => {
    for (const name of items) {
      if (nameTooLong(name)) {
        report(
          "NameTooLong",
          `Name ${JSON.stringify(name)} in ${owner} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          column,
        );
      }
    }
  };
  const label = `table ${identity.schema}.${identity.name}`;
  names(label, [...(statement.schema === undefined ? [] : [statement.schema]), statement.name]);
  const columns: DatabaseColumn[] = [];
  const constraints: Constraint[] = [];
  for (const element of statement.elements) {
    if (element._tag !== "ColumnDefinition") {
      const model = tableConstraintModel(element);
      names(label, constraintNames(model));
      constraints.push(model);
      continue;
    }
    const dataType = toDataType(element.type);
    if (Result.isFailure(dataType)) {
      report(
        "InvalidDataType",
        `Column ${element.name}: ${dataType.failure.message}`,
        element.name,
      );
    }
    const columnConstraints = [
      ...(element.collation === undefined
        ? []
        : [{ kind: collateKind, properties: { collation: element.collation } }]),
      ...element.constraints.map(columnConstraintModel),
    ];
    names(label, [element.name, ...columnConstraints.flatMap(constraintNames)], element.name);
    columns.push({
      constraints: columnConstraints,
      dataType: Result.isSuccess(dataType) ? dataType.success : null,
      key: element.name,
      name: element.name,
    });
  }
  return { columns, constraints, identity, name: identity.name, options: {} };
};

/**
 * Maps a PostgreSQL schema document to the shared model (ADR 0003 Decision 5). Identities have no
 * catalog: `schema` is the namespace, and unqualified names resolve to `public`. `namespaces`
 * holds the predefined `public` and one entry per `CREATE SCHEMA`.
 *
 * Statements are read in order, as PostgreSQL executes them: an object must follow the
 * `CREATE SCHEMA` of its namespace, and `IF NOT EXISTS` on an existing object adds nothing.
 * It fails with a `SchemaDiffError` listing every diagnostic.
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
    const namespaces = new Map<string, DatabaseNamespace>(
      predefinedNamespaces.map((name) => [name, namespaceModel(name)]),
    );
    // PostgreSQL relations share one name space per schema (`pg_class`): tables, indexes and
    // views. `indexes` maps an index's relation key to its table's key.
    const relations = new Map<string, DatabaseTable>();
    const indexes = new Map<string, { readonly index: DatabaseIndex; readonly table: string }>();
    const tableIndexes = new Map<string, DatabaseIndex[]>();
    const views = new Map<string, DatabaseView>();
    const createSchema = (statement: CreateSchema) => {
      const identity = { name: statement.name };
      if (nameTooLong(statement.name)) {
        report(
          identity,
          "NameTooLong",
          `Schema name ${JSON.stringify(statement.name)} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
        );
      }
      if (reservedNamespaceName(statement.name)) {
        report(
          identity,
          "ReservedNamespaceName",
          `Schema name ${JSON.stringify(statement.name)} is reserved for system schemas (pg_ prefix and information_schema)`,
        );
      }
      if (!namespaces.has(statement.name)) {
        namespaces.set(statement.name, namespaceModel(statement.name));
      } else if (!statement.ifNotExists) {
        report(
          identity,
          predefinedNamespaces.includes(statement.name)
            ? "PredefinedNamespace"
            : "DuplicateNamespace",
          predefinedNamespaces.includes(statement.name)
            ? `Schema ${statement.name} already exists in every database; use CREATE SCHEMA IF NOT EXISTS or remove the statement`
            : `Schema ${statement.name} is created twice`,
        );
      }
    };
    const createTable = (statement: CreateTable) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const table = tableModel(statement, identity, (code, message, column) =>
        report(identity, code, message, column),
      );
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          `Table ${identity.schema}.${identity.name} is in schema ${identity.schema}, which no earlier CREATE SCHEMA declares`,
        );
      }
      const key = tableKey(identity);
      const existing = relations.get(key);
      if (existing === undefined && !indexes.has(key) && !views.has(key)) {
        relations.set(key, table);
      } else if (
        !statement.ifNotExists ||
        existing === undefined ||
        !schemaValueEqual(existing as unknown as SchemaValue, table as unknown as SchemaValue)
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        report(
          identity,
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `CREATE TABLE IF NOT EXISTS ${identity.schema}.${identity.name} differs from the existing relation and would be skipped`
            : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
        );
      }
    };
    const createIndex = (statement: CreateIndex) => {
      const target = relationIdentity(statement.schema, statement.table);
      // The index lives in its table's schema; PostgreSQL forbids qualifying its name.
      const identity = relationIdentity(target.schema, statement.name);
      for (const name of [statement.schema, statement.table, statement.name]) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in index ${identity.schema}.${identity.name} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      const owner = tableKey(target);
      if (!relations.has(owner)) {
        report(
          identity,
          "UndeclaredTable",
          `Index ${identity.schema}.${identity.name} is on table ${target.schema}.${target.name}, which no earlier CREATE TABLE declares`,
        );
        return;
      }
      const index = indexModel(statement);
      const key = tableKey(identity);
      const existing = indexes.get(key);
      if (existing === undefined && !relations.has(key) && !views.has(key)) {
        indexes.set(key, { index, table: owner });
        tableIndexes.set(owner, [...(tableIndexes.get(owner) ?? []), index]);
      } else if (
        !statement.ifNotExists ||
        existing === undefined ||
        existing.table !== owner ||
        !schemaValueEqual(existing.index as unknown as SchemaValue, index as unknown as SchemaValue)
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        report(
          identity,
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `CREATE INDEX IF NOT EXISTS ${identity.schema}.${identity.name} differs from the existing relation and would be skipped`
            : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
        );
      }
    };
    const createView = (statement: CreateView) => {
      const identity = relationIdentity(statement.schema, statement.name);
      const label = `view ${identity.schema}.${identity.name}`;
      for (const name of [statement.schema, statement.name, ...(statement.columns ?? [])]) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          `View ${identity.schema}.${identity.name} is in schema ${identity.schema}, which no earlier CREATE SCHEMA declares`,
        );
      }
      const key = tableKey(identity);
      if (relations.has(key) || indexes.has(key) || views.has(key)) {
        report(
          identity,
          "RelationNameCollision",
          `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
        );
        return;
      }
      views.set(key, viewModel(statement, identity));
    };
    for (const statement of statements) {
      switch (statement._tag) {
        case "CreateSchema":
          createSchema(statement);
          break;
        case "CreateTable":
          createTable(statement);
          break;
        case "CreateIndex":
          createIndex(statement);
          break;
        case "CreateView":
          createView(statement);
          break;
      }
    }
    const database: DatabaseSchema = {
      namespaces: [...namespaces.values()],
      tables: [...relations].map(([key, table]) => {
        const items = tableIndexes.get(key);
        return items === undefined ? table : { ...table, indexes: items };
      }),
      ...(views.size ? { views: [...views.values()] } : {}),
    };
    // Undeclared namespaces are reported above, in statement order.
    diagnostics.push(
      ...validateDatabase(database, side).filter((item) => item.code !== "UndeclaredNamespace"),
    );
    return diagnostics.length
      ? Effect.fail(new SchemaDiffError({ diagnostics }))
      : Effect.succeed(database);
  });

const refuse = (message: string) => Effect.fail(new EncodeError({ message }));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const namespaceStatement = (
  namespace: DatabaseNamespace,
): Effect.Effect<readonly CreateSchema[], EncodeError> => {
  const options = isRecord(namespace.options) ? Object.entries(namespace.options) : undefined;
  if (
    !isRecord(namespace.identity) ||
    namespace.identity.catalog !== undefined ||
    namespace.identity.name !== namespace.name ||
    typeof namespace.name !== "string" ||
    options === undefined ||
    options.some(([key, value]) => key !== predefinedOption || value !== true)
  ) {
    return refuse(
      "Database model contains a namespace with a catalog, option or identity unsupported by PostgreSQL",
    );
  }
  const predefined = options.length > 0;
  if (predefined !== predefinedNamespaces.includes(namespace.name)) {
    return refuse(
      predefined
        ? `Namespace ${namespace.name} is marked predefined, but only ${predefinedNamespaces.join(", ")} exists in every database`
        : `Namespace ${namespace.name} exists in every database and must be marked ${predefinedOption}`,
    );
  }
  return Effect.succeed(
    predefined ? [] : [{ _tag: "CreateSchema", ifNotExists: false, name: namespace.name }],
  );
};

const columnSyntax = (column: DatabaseColumn): Effect.Effect<ColumnDefinition, EncodeError> =>
  Effect.gen(function* () {
    if (!isRecord(column) || column.key !== column.name || typeof column.name !== "string") {
      return yield* refuse("Database model contains a column key that differs from its name");
    }
    const type = fromDataType(column.dataType);
    if (Result.isFailure(type)) {
      return yield* refuse(`Column ${column.name}: ${type.failure.message}`);
    }
    const constraints = Array.isArray(column.constraints) ? column.constraints : [];
    const collations = constraints.filter((item) => item?.kind === collateKind);
    const collation = collations[0]?.properties["collation"];
    if (
      collations.length > 1 ||
      (collations.length === 1 &&
        (typeof collation !== "string" || Object.keys(collations[0]!.properties).length !== 1))
    ) {
      return yield* refuse(`Column ${column.name} has an unsupported Collate constraint`);
    }
    const others: ColumnConstraint[] = yield* Effect.forEach(
      constraints.filter((item) => item?.kind !== collateKind),
      columnConstraintSyntax,
    );
    return {
      _tag: "ColumnDefinition" as const,
      ...(typeof collation === "string" ? { collation } : {}),
      constraints: others,
      name: column.name,
      type: type.success,
    };
  });

const tableSyntax = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
): Effect.Effect<CreateTable, EncodeError> =>
  Effect.gen(function* () {
    const identity = isRecord(table.identity) ? table.identity : undefined;
    if (
      identity === undefined ||
      identity.catalog !== undefined ||
      typeof identity.schema !== "string" ||
      identity.name !== table.name ||
      typeof table.name !== "string"
    ) {
      return yield* refuse(
        "Database model contains a table identity unsupported by PostgreSQL: no catalog, a schema and a name equal to the table name",
      );
    }
    if (!declared.has(identity.schema)) {
      return yield* refuse(
        `Table ${identity.schema}.${identity.name} is in an undeclared namespace ${identity.schema}`,
      );
    }
    if (!isRecord(table.options) || Object.keys(table.options).length) {
      return yield* refuse(
        `Table ${identity.schema}.${identity.name} has options unsupported by PostgreSQL`,
      );
    }
    const columns = yield* Effect.forEach(table.columns ?? [], columnSyntax);
    const constraints: TableConstraint[] = yield* Effect.forEach(
      table.constraints ?? [],
      tableConstraintSyntax,
    );
    return {
      _tag: "CreateTable" as const,
      elements: [...columns, ...constraints],
      ifNotExists: false,
      name: table.name,
      schema: identity.schema,
    };
  });

/** The statements of a table: `CREATE TABLE`, then each of its indexes in order. */
const tableStatements = (
  table: DatabaseTable,
  declared: ReadonlySet<string>,
): Effect.Effect<readonly Statement[], EncodeError> =>
  Effect.gen(function* () {
    const created = yield* tableSyntax(table, declared);
    if (table.indexes !== undefined && !Array.isArray(table.indexes)) {
      return yield* refuse(`Table ${created.schema}.${created.name} has malformed indexes`);
    }
    const items = yield* Effect.forEach(table.indexes ?? [], (index) =>
      indexSyntax(index, created.schema!, created.name),
    );
    return [created, ...items];
  });

/**
 * Whether two models are equal, with namespaces compared as a set and tables in order. An empty
 * index list is the same as none.
 */
const sameModel = (model: DatabaseSchema, restored: DatabaseSchema): boolean => {
  const comparable = (table: DatabaseTable) => {
    const { indexes, ...rest } = table;
    return (indexes?.length ? table : rest) as unknown as SchemaValue;
  };
  const before = model.namespaces ?? [];
  const after = restored.namespaces ?? [];
  return (
    before.length === after.length &&
    before.every((namespace) =>
      after.some((other) =>
        schemaValueEqual(namespace as unknown as SchemaValue, other as unknown as SchemaValue),
      ),
    ) &&
    schemaValueEqual(model.tables.map(comparable), restored.tables.map(comparable)) &&
    schemaValueEqual(
      (model.views ?? []) as unknown as SchemaValue,
      (restored.views ?? []) as unknown as SchemaValue,
    )
  );
};

const schemaDocument = document(schema, trivia);

/**
 * Writes a model back as PostgreSQL statements, including a JSON-restored one: `CREATE SCHEMA`
 * for every namespace that is not predefined, then every table with a qualified name, each
 * followed by its indexes, then every view with a qualified name. Values the subset cannot write
 * (catalogs, unknown options, constraint kinds, index terms and query nodes, undeclared
 * namespaces, unqualified FROM references, triggers) fail with `EncodeError`, as does any model
 * that does not read back as itself; an invalid model fails with the `SchemaDiffError` of
 * `validateDatabase`.
 */
export const fromDatabaseSchema = (
  model: DatabaseSchema,
): Effect.Effect<readonly Statement[], EncodeError | SchemaDiffError> =>
  Effect.gen(function* () {
    if (!Array.isArray(model.namespaces)) {
      return yield* refuse("A PostgreSQL database model declares its namespaces");
    }
    if (model.triggers?.length) {
      return yield* refuse(
        "Database model contains triggers, which the PostgreSQL model does not support",
      );
    }
    if (model.views !== undefined && !Array.isArray(model.views)) {
      return yield* refuse("Database model contains malformed views");
    }
    const declared = new Set(model.namespaces.map((namespace) => namespace.name));
    if (!declared.has(defaultNamespace)) {
      return yield* refuse(
        `A PostgreSQL database model declares the predefined ${defaultNamespace} namespace`,
      );
    }
    const statements: Statement[] = [
      ...(yield* Effect.forEach(model.namespaces, namespaceStatement)).flat(),
      ...(yield* Effect.forEach(model.tables, (table) => tableStatements(table, declared))).flat(),
      ...(yield* Effect.forEach(model.views ?? [], (view) => viewSyntax(view, declared))),
    ];
    const diagnostics = validateDatabase(model, "after");
    if (diagnostics.length) {
      return yield* Effect.fail(new SchemaDiffError({ diagnostics }));
    }
    // Encoding and reparsing validate the asserted ASTs; the model of the result must be the
    // input, so no value is dropped or normalized silently.
    const text = yield* schemaDocument
      .encode(statements)
      .pipe(
        Effect.catchDefect(() =>
          refuse("Invalid PostgreSQL constraint, expression or name in database model"),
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
        "Database model contains values that PostgreSQL does not represent as given",
      );
    }
    return decoded;
  });
