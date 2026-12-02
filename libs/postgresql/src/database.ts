import { Effect, Result } from "effect";

import { document, EncodeError } from "@uncutsql/codec";
import { SchemaDiffError, schemaValueEqual, tableKey, validateDatabase } from "@uncutsql/core";
import type {
  Constraint,
  DatabaseColumn,
  DatabaseIndex,
  DatabaseNamespace,
  DatabaseSchema,
  DatabaseSequence,
  DatabaseTable,
  DatabaseView,
  DiffDiagnostic,
  SchemaValue,
  TableIdentity,
} from "@uncutsql/core";

import type { AlterTable } from "./codecs/alter-table.ts";
import type { CreateIndex } from "./codecs/create-index.ts";
import type { CreateSchema } from "./codecs/create-schema.ts";
import type { CreateSequence } from "./codecs/create-sequence.ts";
import type { CreateTable } from "./codecs/create-table/types.ts";
import type { CreateView } from "./codecs/create-view.ts";
import type { Statement } from "./codecs/schema.ts";
import { schema } from "./grammar.ts";
import { trivia } from "./lexer/trivia.ts";
import {
  collateKind,
  columnConstraintModel,
  constraintNames,
  tableConstraintModel,
} from "./model/constraints.ts";
import { toDataType } from "./model/data-type.ts";
import type { DataType } from "./model/data-type.ts";
import {
  defaultNamespace,
  maxNameBytes,
  namespaceModel,
  nameTooLong,
  predefinedNamespaces,
  relationIdentity,
  reservedNamespaceName,
} from "./model/identity.ts";
import { indexModel, methodViolations } from "./model/indexes.ts";
import { namespaceStatement } from "./model/namespaces.ts";
import {
  nextvalDefault,
  ownedByOf,
  sequenceFunctionCalls,
  sequenceModel,
  sequenceSyntax,
} from "./model/sequences.ts";
import { tableStatements } from "./model/tables.ts";
import { isMaterialized, viewModel, viewSyntax } from "./model/views.ts";

type Side = DiffDiagnostic["side"];

/** The sequence checks of the schema being read, which a table's expressions need. */
interface TableHooks {
  /** The `Default` constraint with its `nextval` call resolved to a sequence. */
  readonly resolveDefault: (model: Constraint, column: string) => Constraint;
  /** Reports the sequence functions called in `node`, which stands in `place`. */
  readonly scan: (place: string, node: unknown, column?: string) => void;
}

/** The model of a table, with the diagnostics of its names and types. */
const tableModel = (
  statement: CreateTable,
  identity: TableIdentity,
  report: (code: string, message: string, column?: string) => void,
  hooks: TableHooks,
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
      hooks.scan(label, element);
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
      ...element.constraints.map((constraint) => {
        const model = columnConstraintModel(constraint);
        if (constraint._tag === "Default") {
          return hooks.resolveDefault(model, element.name);
        }
        hooks.scan(label, constraint, element.name);
        return model;
      }),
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
    const sequences = new Map<string, DatabaseSequence>();
    const taken = (key: string) =>
      relations.has(key) || indexes.has(key) || views.has(key) || sequences.has(key);
    const scan = (identity: TableIdentity, place: string, node: unknown, column?: string) => {
      for (const name of sequenceFunctionCalls(node)) {
        report(
          identity,
          "UnsupportedSequenceFunction",
          `${name} in ${place} is not supported: ${name === "nextval" ? "only a whole column default can call nextval" : `${name} reads or changes session state, which is not a declaration`}`,
          column,
        );
      }
    };
    const resolveDefault = (identity: TableIdentity, model: Constraint, column: string) => {
      const expression = model.properties["expression"];
      const found = nextvalDefault(expression);
      if (found.kind === "other") {
        scan(identity, `the default of column ${column}`, expression, column);
        return model;
      }
      if (found.kind === "unbound") {
        report(
          identity,
          "UnboundSequenceReference",
          `The default of column ${column} calls nextval, but ${found.reason}`,
          column,
        );
        return model;
      }
      const key = tableKey(found.sequence);
      if (!sequences.has(key)) {
        const other = relations.has(key)
          ? "a table"
          : views.has(key)
            ? "a view"
            : indexes.has(key)
              ? "an index"
              : undefined;
        report(
          identity,
          other === undefined ? "UndeclaredSequence" : "NotASequence",
          other === undefined
            ? `The default of column ${column} uses sequence ${found.sequence.schema}.${found.sequence.name}, which no earlier CREATE SEQUENCE declares`
            : `The default of column ${column} calls nextval on ${found.sequence.schema}.${found.sequence.name}, which is ${other}, not a sequence`,
          column,
        );
        return model;
      }
      return {
        ...model,
        properties: {
          ...model.properties,
          expression: { _tag: "NextValue", sequence: found.sequence },
        },
      };
    };
    const createSequence = (statement: CreateSequence) => {
      const identity = relationIdentity(statement.schema, statement.name);
      for (const name of [statement.schema, statement.name]) {
        if (name !== undefined && nameTooLong(name)) {
          report(
            identity,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in sequence ${identity.schema}.${identity.name} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      if (!namespaces.has(identity.schema!)) {
        report(
          identity,
          "UndeclaredNamespace",
          `Sequence ${identity.schema}.${identity.name} is in schema ${identity.schema}, which no earlier CREATE SCHEMA declares`,
        );
      }
      const { definition, problems } = sequenceModel(statement);
      for (const problem of problems) {
        report(
          identity,
          "InvalidSequenceOptions",
          `Sequence ${identity.schema}.${identity.name}: ${problem}`,
        );
      }
      let owner: DatabaseSequence["owner"];
      const written = ownedByOf(statement);
      if (written !== undefined) {
        const target = relationIdentity(written.schema, written.table);
        const key = tableKey(target);
        const label = `${target.schema}.${target.name}.${written.column}`;
        const table = relations.get(key);
        if (target.schema !== identity.schema) {
          report(
            identity,
            "SequenceOwnerSchema",
            `Sequence ${identity.schema}.${identity.name} is owned by ${label}, which is in another schema: PostgreSQL requires the same schema`,
          );
        } else if (table === undefined) {
          const other = views.has(key) ? "a view" : indexes.has(key) ? "an index" : undefined;
          report(
            identity,
            other === undefined ? "UndeclaredTable" : "SequenceOwnerNotTable",
            other === undefined
              ? `Sequence ${identity.schema}.${identity.name} is owned by ${label}, whose table no earlier CREATE TABLE declares`
              : `Sequence ${identity.schema}.${identity.name} is owned by ${label}, but ${target.name} is ${other}, not a table`,
          );
        } else if (!(table.columns ?? []).some((column) => column.name === written.column)) {
          report(
            identity,
            "UndeclaredColumn",
            `Sequence ${identity.schema}.${identity.name} is owned by ${label}, but the table does not declare column ${written.column}`,
            written.column,
          );
        } else {
          owner = { column: written.column, table: target };
        }
      }
      const sequence: DatabaseSequence = {
        definition,
        identity,
        name: identity.name,
        ...(owner === undefined ? {} : { owner }),
      };
      const key = tableKey(identity);
      const existing = sequences.get(key);
      if (!taken(key)) {
        sequences.set(key, sequence);
      } else if (
        !statement.ifNotExists ||
        existing === undefined ||
        !schemaValueEqual(existing as unknown as SchemaValue, sequence as unknown as SchemaValue)
      ) {
        // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
        report(
          identity,
          statement.ifNotExists ? "IgnoredIfNotExists" : "RelationNameCollision",
          statement.ifNotExists
            ? `CREATE SEQUENCE IF NOT EXISTS ${identity.schema}.${identity.name} differs from the existing relation and would be skipped`
            : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
        );
      }
    };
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
      const table = tableModel(
        statement,
        identity,
        (code, message, column) => report(identity, code, message, column),
        {
          resolveDefault: (model, column) => resolveDefault(identity, model, column),
          scan: (place, node, column) => scan(identity, place, node, column),
        },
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
      if (existing === undefined && !indexes.has(key) && !views.has(key) && !sequences.has(key)) {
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
      scan(identity, "an index", statement);
      const owner = tableKey(target);
      const ownerView = views.get(owner);
      if (ownerView !== undefined && isMaterialized(ownerView)) {
        // ADR 0020 Decision 6: a materialized view has no indexes in the model yet.
        report(
          identity,
          "UnsupportedMaterializedViewIndex",
          `Index ${identity.schema}.${identity.name} is on materialized view ${target.schema}.${target.name}: indexes on materialized views are not supported yet`,
        );
        return;
      }
      if (!relations.has(owner)) {
        report(
          identity,
          "UndeclaredTable",
          `Index ${identity.schema}.${identity.name} is on table ${target.schema}.${target.name}, which no earlier CREATE TABLE declares`,
        );
        return;
      }
      for (const violation of methodViolations(statement)) {
        report(
          identity,
          "UnsupportedIndexMethodOption",
          `Index ${identity.schema}.${identity.name}: ${violation}`,
        );
      }
      const columns = relations.get(owner)!.columns ?? [];
      const index = indexModel(
        statement,
        (name) =>
          columns.find((column) => column.name === name)?.dataType as unknown as
            | DataType
            | undefined,
      );
      const key = tableKey(identity);
      const existing = indexes.get(key);
      if (existing === undefined && !relations.has(key) && !views.has(key) && !sequences.has(key)) {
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
      const view = viewModel(statement, identity);
      scan(identity, "a view", statement);
      if (taken(key)) {
        const existing = views.get(key);
        if (
          statement.ifNotExists !== true ||
          existing === undefined ||
          !schemaValueEqual(existing as unknown as SchemaValue, view as unknown as SchemaValue)
        ) {
          // IF NOT EXISTS has no model meaning: a different definition would be silently skipped.
          report(
            identity,
            statement.ifNotExists === true ? "IgnoredIfNotExists" : "RelationNameCollision",
            statement.ifNotExists === true
              ? `CREATE MATERIALIZED VIEW IF NOT EXISTS ${identity.schema}.${identity.name} differs from the existing relation and would be skipped`
              : `Relation ${identity.schema}.${identity.name} is declared twice in its schema`,
          );
        }
        return;
      }
      views.set(key, view);
    };
    const alterTable = (statement: AlterTable) => {
      const target = relationIdentity(statement.schema, statement.table);
      const key = tableKey(target);
      const label = `${target.schema}.${target.name}`;
      const action = statement.action;
      const model =
        action._tag === "AddConstraint"
          ? tableConstraintModel(action.constraint)
          : columnConstraintModel({ _tag: "Default", expression: action.expression });
      if (action._tag === "AddConstraint") {
        scan(target, `table ${label}`, action.constraint);
      }
      for (const name of [
        ...(statement.schema === undefined ? [] : [statement.schema]),
        statement.table,
        ...(action._tag === "AddConstraint" ? constraintNames(model) : [action.column]),
      ]) {
        if (nameTooLong(name)) {
          report(
            target,
            "NameTooLong",
            `Name ${JSON.stringify(name)} in table ${label} is longer than ${maxNameBytes} bytes; PostgreSQL would truncate it`,
          );
        }
      }
      const table = relations.get(key);
      if (table === undefined) {
        const other = views.has(key) ? "a view" : indexes.has(key) ? "an index" : undefined;
        report(
          target,
          other === undefined ? "UndeclaredTable" : "AlterTableTargetNotTable",
          other === undefined
            ? `ALTER TABLE ${label} targets a table that no earlier CREATE TABLE declares`
            : `ALTER TABLE ${label} targets ${other}, not a table`,
        );
        return;
      }
      if (action._tag === "SetDefault") {
        const columns = table.columns ?? [];
        const index = columns.findIndex((column) => column.name === action.column);
        if (index < 0) {
          report(
            target,
            "UndeclaredColumn",
            `ALTER TABLE ${label} sets the default of column ${action.column}, which the table does not declare`,
            action.column,
          );
          return;
        }
        const column = columns[index]!;
        const kinds = (column.constraints ?? []).map((item) => item.kind);
        const reason = kinds.includes("Default")
          ? "already has a default"
          : kinds.includes("Identity")
            ? "is an identity column, which cannot have a default"
            : kinds.includes("Generated")
              ? "is a generated column, which cannot have a default"
              : undefined;
        if (reason !== undefined) {
          report(
            target,
            reason === "already has a default" ? "DuplicateDefault" : "InvalidColumnDefault",
            `ALTER TABLE ${label} sets the default of column ${action.column}, which ${reason}`,
            action.column,
          );
          return;
        }
        relations.set(key, {
          ...table,
          columns: columns.map((item, at) =>
            at === index
              ? {
                  ...item,
                  constraints: [
                    ...(item.constraints ?? []),
                    resolveDefault(target, model, action.column),
                  ],
                }
              : item,
          ),
        });
        return;
      }
      const name = model.properties.name;
      const declared = [
        ...(table.constraints ?? []),
        ...(table.columns ?? []).flatMap((column) => column.constraints ?? []),
      ].some((item) => name !== undefined && item.properties.name === name);
      if (declared) {
        report(
          target,
          "DuplicateConstraintName",
          `ALTER TABLE ${label} adds constraint ${JSON.stringify(name)}, which the table already declares`,
        );
        return;
      }
      relations.set(key, { ...table, constraints: [...(table.constraints ?? []), model] });
    };
    for (const statement of statements) {
      switch (statement._tag) {
        case "AlterTable":
          alterTable(statement);
          break;
        case "CreateSchema":
          createSchema(statement);
          break;
        case "CreateSequence":
          createSequence(statement);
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
      ...(sequences.size ? { sequences: [...sequences.values()] } : {}),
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

/**
 * Whether two models are equal, with namespaces compared as a set and tables in order. An empty
 * index list is the same as none.
 */
const sameModel = (model: DatabaseSchema, restored: DatabaseSchema): boolean => {
  // ADR 0020: an absent view options map and `{}` are the same value.
  const comparableView = ({ options, ...view }: DatabaseView) =>
    (options === undefined || Object.keys(options).length === 0
      ? view
      : { ...view, options }) as unknown as SchemaValue;
  // ADR 0020: an absent index options map and `{}` are the same value.
  const comparable = (table: DatabaseTable) => {
    const { indexes, ...rest } = table;
    return (indexes?.length
      ? {
          ...rest,
          indexes: indexes.map(({ options, ...index }) =>
            options === undefined || Object.keys(options).length === 0
              ? index
              : { ...index, options },
          ),
        }
      : rest) as unknown as SchemaValue;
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
    schemaValueEqual(
      (model.sequences ?? []) as unknown as SchemaValue,
      (restored.sequences ?? []) as unknown as SchemaValue,
    ) &&
    schemaValueEqual(model.tables.map(comparable), restored.tables.map(comparable)) &&
    schemaValueEqual(
      (model.views ?? []).map(comparableView),
      (restored.views ?? []).map(comparableView),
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
    if (model.sequences !== undefined && !Array.isArray(model.sequences)) {
      return yield* refuse("Database model contains malformed sequences");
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
      ...(yield* Effect.forEach(model.sequences ?? [], (item) => sequenceSyntax(item, declared))),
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
